import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import * as maplibregl from 'maplibre-gl'
import type { GeoJSONSource, Map as MapLibreMap } from 'maplibre-gl'
import type { Feature, FeatureCollection, Polygon } from 'geojson'
import {
  AlertTriangle, Box, Compass, Layers, LoaderCircle, LocateFixed, Minus, Plus, Search, SlidersHorizontal, X,
} from 'lucide-react'
import { api } from '../api/client'
import type {
  AssignmentRow,
  BasemapStyle,
  LayerInfo,
  ProposedShelterSite,
  RegionMetadata,
  ShelterRecord,
} from '../api/types'
import { useWorkspace } from '../state/workspace'
import { transformGeoJsonToGcj02, wgs84ToGcj02 } from '../utils/coordTransform'

maplibregl.setWorkerUrl('/__module_d/maplibre-worker.mjs')

export type MapViewProps = {
  region: RegionMetadata
  shelters: ShelterRecord[]
  activeLayers: string[]
  onActiveLayersChange: (layers: string[]) => void
  resultRows?: AssignmentRow[]
  expandedShelterIds?: string[]
  proposedShelters?: ProposedShelterSite[]
}

type Props = MapViewProps

type StatusBucket = 'ok' | 'amber' | 'full' | 'damaged' | 'unsolved'
type ScaleTier = 'large' | 'medium' | 'small'

function scaleTierFor(capacity: number): ScaleTier {
  const c = Number.isFinite(capacity) ? capacity : 0
  if (c >= 1500) return 'large'
  if (c >= 300) return 'medium'
  return 'small'
}

type RippleSpec = {
  progress: number
  tone: 'damaged' | 'expanded' | 'restored'
}

type ProposedRippleSpec = {
  progress: number
  ftype: 'permanent' | 'temporary'
}

type CalloutItem = {
  sid: string
  lon: number
  lat: number
  name: string
  shortName: string
  bucket: StatusBucket
  isStressed: boolean
  isExpanded: boolean
  expansionTier: 1 | 2 | null
  hasResult: boolean
  origCap: number
  solvedCap: number | null
  capRaw: number
  loadPersons: number | null
  targetH: number
  targetVal: number
  expansionGain: number
  radius2d: number
}

type ProposedCalloutItem = {
  siteId: string
  lon: number
  lat: number
  name: string
  shortName: string
  facilityType: 'permanent' | 'temporary'
  capacityPersons: number
  servedPersons: number
  utilization: number
  costUnits: number
  coveredNodes: number
  catchmentRadiusM: number
  nearestCommunity: string | null
  targetH: number
  radiusM: number
  radius2d: number
  overviewRank: number
}

const DEFAULT_3D_PITCH = 50
const DEFAULT_3D_BEARING = -18
const MORPH_DURATION_MS = 1050
const DELTA_FLASH_HOLD_MS = 2200
const FIT_PADDING = { top: 96, bottom: 92, left: 416, right: 88 }

const PROPOSED_SOURCE_IDS = [
  'sp-proposed-source-catchment',
  'sp-proposed-source-rings',
  'sp-proposed-source-2d',
  'sp-proposed-source-3d',
] as const

const PROPOSED_LAYER_IDS = [
  'sp-proposed-layer-catchment-fill',
  'sp-proposed-layer-catchment-stroke',
  'sp-proposed-layer-ring-outer',
  'sp-proposed-layer-ring-inner',
  'sp-proposed-layer-ring-focus',
  'sp-proposed-layer-2d-halo',
  'sp-proposed-layer-2d-circle',
  'sp-proposed-layer-2d-core',
  'sp-proposed-layer-3d-ripple',
  'sp-proposed-layer-3d-plinth',
  'sp-proposed-layer-3d-body',
  'sp-proposed-layer-3d-cap',
] as const

const INT_FMT = new Intl.NumberFormat('zh-CN')

function compactShelterName(rawName: string): string {
  const s = (rawName || '').trim()
  if (!s) return '避难场所'
  if (s.includes('孙中山纪念堂')) return '纪念堂广场'
  if (s.includes('华侨中学初中部')) return '华侨初中'
  if (s.includes('华侨中学高中部')) return '华侨高中'
  if (s.includes('技师学院')) return '技师学院'
  if (s.includes('纪念图书馆')) return '纪念图书馆'

  let cleaned = s
    .replace(/^中山市?石岐街道?/, '')
    .replace(/^中山市?/, '')
    .replace(/^石岐街道/, '')
    .replace(/（[^）]*）/g, '')
    .replace(/\([^)]*\)/g, '')
    .replace(/室内应急避[护难]场所$/, '')
    .replace(/应急避[护难]场所$/, '')
    .replace(/应急避护中心$/, '')
    .replace(/避护中心$/, '')
    .replace(/党群服务中心办公楼$/, '')
    .replace(/党群服务中心$/, '')
    .replace(/经联社办公楼$/, '经联社')
    .replace(/福利楼$/, '')
    .trim()

  if (cleaned.startsWith('石岐') && cleaned.length > 6) {
    cleaned = cleaned.slice(2)
  }
  if (cleaned === '厚兴郑伟权学校') cleaned = '郑伟权学校'
  if (cleaned === '中心小学' && s.includes('石岐')) cleaned = '石岐中心小学'
  if (cleaned === '中学' && s.includes('石岐')) cleaned = '石岐中学'
  if (cleaned === '文化公园' && s.includes('石岐')) cleaned = '石岐文化公园'
  if (cleaned === '实验小学' && s.startsWith('石岐')) cleaned = '石岐实验小学'

  // Strip redundant community prefix when a specific sub-village/unit name follows (e.g. 东裕社区库充经联社 -> 库充经联社)
  const subMatch = cleaned.match(/^.{2,4}社区(.{3,})$/)
  if (subMatch) cleaned = subMatch[1]

  if (cleaned === '体育馆' && s.includes('石岐')) cleaned = '石岐体育馆'
  if (!cleaned) cleaned = s
  return cleaned.length > 6 ? `${cleaned.slice(0, 6)}` : cleaned
}

function compactProposedName(rawName: string, community?: string | null): string {
  const s = (rawName || '').trim()
  const idxMatch = s.match(/(\d{1,2})\s*$/)
  const idx = idxMatch ? idxMatch[1] : ''
  let base = s
    .replace(/[·\s-]*拟建(?:永久|临时)(?:固定|应急)?(?:避难)?(?:场所|所|点)?\d*\s*$/, '')
    .replace(/^中山市?石岐街道?/, '')
    .replace(/^中山市?东区街道?/, '')
    .replace(/^石岐街道?/, '')
    .replace(/^东区街道?/, '')
    .replace(/^中山市?/, '')
    .replace(/片区$/, '')
    .trim()
  if (!base && community) {
    base = community
      .replace(/^中山市?(?:石岐|东区)街道?/, '')
      .replace(/^(?:石岐|东区)街道?/, '')
      .replace(/片区$/, '')
      .trim()
  }
  if (base.includes('华侨中学初中部')) base = '华侨初中'
  else if (base.includes('华侨中学高中部')) base = '华侨高中'
  else if (base.includes('孙中山纪念堂')) base = '纪念堂'

  if (base.endsWith('社区') && base.length > 3) base = base.slice(0, -2)
  if (base.length > 4 && /(?:小学|中学|学校|公园|广场|中心)$/.test(base)) {
    const stem = base.slice(0, -2)
    if (stem.length >= 2) base = stem
  }
  if (!base) base = '规划点'
  const maxBase = idx ? 4 : 5
  const clipped = base.length > maxBase ? base.slice(0, maxBase) : base
  return idx ? `${clipped}${idx}` : clipped
}

function proposedColumnRadius(facilityType: 'permanent' | 'temporary', util: number): number {
  const u = Number.isFinite(util) ? Math.min(1, Math.max(0, util)) : 0.8
  return facilityType === 'permanent' ? Math.round(45 + u * 3) : Math.round(35 + u * 3)
}

function proposedTargetHeight(facilityType: 'permanent' | 'temporary', util: number, served: number): number {
  const u = Number.isFinite(util) ? Math.min(1, Math.max(0, util)) : 0.8
  const sNorm = facilityType === 'permanent'
    ? Math.min(1, Math.max(0, served / 5000))
    : Math.min(1, Math.max(0, served / 1800))
  const mix = u * 0.55 + sNorm * 0.45
  return facilityType === 'permanent' ? Math.round(475 + mix * 55) : Math.round(365 + mix * 45)
}

function estimateVirtualPillWidth(shortName: string, valText: string, compact: boolean, zoomedCompact = false): number {
  if (compact) {
    if (zoomedCompact) {
      return Math.max(70, 26 + shortName.length * 10.4 + valText.length * 6.6)
    }
    return Math.max(40, 20 + valText.length * 6.8)
  }
  const badgeW = 54
  const nameW = shortName.length * 11.4
  const valW = valText.length * 6.8 + 4
  return Math.max(126, 28 + badgeW + nameW + valW)
}

function formatCompactVal(val: number, isStressed: boolean, rolling: boolean): string {
  if (isStressed) {
    if (rolling && val > 0) return val >= 1000 ? `${(val / 1000).toFixed(1)}k人` : `${Math.round(val)}人`
    return '停用'
  }
  const n = Math.max(0, Math.round(val))
  if (n >= 1000) {
    const k = n / 1000
    return Number.isInteger(k) ? `${k}k人` : `${k.toFixed(1)}k人`
  }
  return `${n}人`
}

function formatFullVal(val: number, isStressed: boolean, rolling: boolean): string {
  if (isStressed) {
    return rolling && val > 0 ? `${INT_FMT.format(Math.round(val))}人` : '停用'
  }
  return `${INT_FMT.format(Math.max(0, Math.round(val)))}人`
}

function formatDeltaBadge(delta: number, tier: 1 | 2 | null = null): string {
  const n = Math.round(delta)
  if (n === 0) return ''
  const base = n > 0 ? `+${INT_FMT.format(n)}` : `−${INT_FMT.format(Math.abs(n))}`
  const tierTag = n > 0 ? formatTierTag(tier) : ''
  return tierTag ? `${base}·${tierTag}` : base
}

function estimatePillWidth(shortName: string, valText: string, deltaText: string, compact: boolean, zoomedCompact = false): number {
  if (compact) {
    if (zoomedCompact) {
      return Math.max(68, 26 + shortName.length * 10.4 + valText.length * 6.6)
    }
    return Math.max(38, 20 + valText.length * 6.8)
  }
  const valW = valText.length * 6.8 + 4
  const nameW = shortName.length * 11.4
  const deltaW = deltaText ? deltaText.length * 6.4 + 14 : 0
  return Math.max(78, 28 + nameW + valW + deltaW)
}

const CHROME_OVERLAY_SELECTOR = [
  '.dx-topbar',
  '.dx-panel',
  '.dx-kpi-strip',
  '.dx-popover',
  '.mp-top-right',
  '.mp-shelter-card',
  '.mp-layer-panel',
  '.mp-filter-panel',
  '.mp-status-banner',
  '.mp-legend-strip',
  '.ad-window',
  '.ad-launcher',
  '.dx-snapshot',
  '.tri-state-switcher',
  '.dd-dock',
  '.dd-capsule',
  '.maplibregl-ctrl-scale',
].join(',')

const SHELTER_RING_SUFFIXES = [
  'pulse',
  'expanded-outer',
  'expanded-inner',
  'stressed-ring',
  'selected-ring',
  'circle',
] as const

const VALID_WALK_MINS = new Set([10, 15, 20, 30])

function normalizeOptionToShelterId(id: string): string {
  return String(id || '').replace(/^(?:RECOVERY_|OPT_)/i, '').replace(/_T\d+$/i, '')
}

function parseOptionTierNum(id: string): 1 | 2 | null {
  const m = String(id || '').match(/_T([12])$/i)
  if (!m) return null
  return m[1] === '2' ? 2 : 1
}

function formatTierTag(tier: 1 | 2 | null): string {
  return tier === 2 ? 'Ⅱ档' : tier === 1 ? 'Ⅰ档' : ''
}

function dataAssetFor(layerId: string): string {
  if (layerId === 'population_grid' || layerId === 'population_3d') return 'population_heatmap'
  if (layerId === 'shelter_3d') return 'shelter_capacity'
  return layerId
}

function baseShelterRadius(capacity: number): number {
  const c = Number.isFinite(capacity) ? Math.max(10, capacity) : 100
  if (c <= 200) return 5.0 + ((c - 10) / 190) * 1.8
  if (c <= 1500) return 6.8 + ((c - 200) / 1300) * 2.4
  const clamped = Math.min(c, 8000)
  return 9.2 + ((clamped - 1500) / 6500) * 2.8
}

function routineCylinderRadius(capacity: number): number {
  const c = Number.isFinite(capacity) ? Math.max(10, capacity) : 100
  if (c <= 200) return 30 + ((c - 10) / 190) * 6
  if (c <= 1500) return 36 + ((c - 200) / 1300) * 5
  const clamped = Math.min(c, 8000)
  return 41 + ((clamped - 1500) / 6500) * 4
}

function routineCylinderHeight(capacity: number, util: number | null = null): number {
  const c = Number.isFinite(capacity) ? Math.max(10, capacity) : 100
  let base: number
  if (c <= 200) base = 242 + ((c - 10) / 190) * 44
  else if (c <= 1500) base = 286 + ((c - 200) / 1300) * 46
  else base = 332 + ((Math.min(c, 8000) - 1500) / 6500) * 46
  if (util !== null) {
    const loadScale = 0.9 + Math.min(1, Math.max(0, util)) * 0.14
    return Math.round(Math.max(228, base * loadScale))
  }
  return Math.round(base)
}

function targetShelterHeight(
  capRaw: number,
  util: number | null,
  isStressed: boolean,
  isExpanded: boolean,
  expansionTier: 1 | 2 | null = null,
): number {
  const capNorm = Math.min(1, Math.max(0, (Math.min(capRaw, 8000) - 10) / 7990))
  if (isStressed) return Math.round(546 + capNorm * 34)
  if (isExpanded) {
    // Give Tier-2 (Ⅱ档 deep expansion) +48m extra elevation over Tier-1 (Ⅰ档) so mixed-tier depth reads off the 3D skyline
    const tierBoost = expansionTier === 2 ? 48 : 0
    return Math.round(466 + capNorm * 42 + tierBoost)
  }
  return routineCylinderHeight(capRaw, util)
}

function makeRingPolygon(
  lon: number,
  lat: number,
  innerRadiusMeters: number,
  outerRadiusMeters: number,
  sides = 24,
): Polygon {
  const latRad = (lat * Math.PI) / 180
  const cosLat = Math.max(0.25, Math.cos(latRad))
  const dLatOut = outerRadiusMeters / 111320
  const dLonOut = outerRadiusMeters / (111320 * cosLat)
  const dLatIn = innerRadiusMeters / 111320
  const dLonIn = innerRadiusMeters / (111320 * cosLat)
  const outer: [number, number][] = []
  const inner: [number, number][] = []
  for (let i = 0; i < sides; i++) {
    const a = (i / sides) * Math.PI * 2
    outer.push([lon + Math.cos(a) * dLonOut, lat + Math.sin(a) * dLatOut])
  }
  outer.push(outer[0])
  for (let i = sides - 1; i >= 0; i--) {
    const a = (i / sides) * Math.PI * 2
    inner.push([lon + Math.cos(a) * dLonIn, lat + Math.sin(a) * dLatIn])
  }
  inner.push(inner[0])
  return { type: 'Polygon', coordinates: [outer, inner] }
}

function quantileSorted(sorted: number[], q: number): number {
  if (!sorted.length) return 0
  const pos = (sorted.length - 1) * q
  const lo = Math.floor(pos)
  const hi = Math.ceil(pos)
  if (lo === hi) return sorted[lo]
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo)
}

function makeCirclePolygon(lon: number, lat: number, radiusMeters: number, sides = 20): Polygon {
  const latRad = (lat * Math.PI) / 180
  const dLat = radiusMeters / 111320
  const dLon = radiusMeters / (111320 * Math.max(0.25, Math.cos(latRad)))
  const ring: [number, number][] = []
  for (let i = 0; i < sides; i++) {
    const a = (i / sides) * Math.PI * 2
    ring.push([lon + Math.cos(a) * dLon, lat + Math.sin(a) * dLat])
  }
  ring.push(ring[0])
  return { type: 'Polygon', coordinates: [ring] }
}

/**
 * Converts WorldPop cells into sculpted, quantile-normalized 3D urban density prisms.
 * Uses region-adaptive percentiles (p20..p98 -> __t in 0..1) and a steep architectural power curve
 * (h = 6 + t^2.35 * 210) with slim 0.26*cellStep footprints so residential fabric stays low & airy
 * (6–40m) with crisp rivers/arterials visible, while true urban cores soar into 150–216m orange peaks.
 */
function buildPopulationExtrusionGeoJson(source: FeatureCollection): FeatureCollection {
  const srcFeatures = source.features
  const n = srcFeatures.length
  if (!n) return { type: 'FeatureCollection', features: [] }

  const stride = n > 20000 ? 3 : 2
  const cellStep = 0.0008333333 * stride
  const footprint = stride >= 3 ? 0.31 : 0.26
  const rx = cellStep * footprint
  const ry = cellStep * footprint

  const out: Feature<Polygon>[] = []
  const buckets = new Map<string, { sumLon: number; sumLat: number; count: number; sumPop: number }>()

  for (let i = 0; i < n; i++) {
    const f = srcFeatures[i]
    if (!f.geometry || f.geometry.type !== 'Point') continue
    const pop = Number(f.properties?.pop_est ?? 0)
    if (!Number.isFinite(pop) || pop <= 0) continue
    const [lon, lat] = f.geometry.coordinates as [number, number]
    const r = typeof f.properties?.row === 'number' ? Math.floor(f.properties.row / stride) : Math.floor(lat / cellStep)
    const c = typeof f.properties?.col === 'number' ? Math.floor(f.properties.col / stride) : Math.floor(lon / cellStep)
    const key = `${r}:${c}`
    const prev = buckets.get(key)
    if (prev) {
      prev.sumLon += lon
      prev.sumLat += lat
      prev.count += 1
      prev.sumPop += pop
    } else {
      buckets.set(key, { sumLon: lon, sumLat: lat, count: 1, sumPop: pop })
    }
  }

  const normArea = stride * stride
  const positiveDensities: number[] = []
  buckets.forEach((b) => {
    const d = b.sumPop / normArea
    if (d >= 6) positiveDensities.push(d)
  })
  if (!positiveDensities.length) return { type: 'FeatureCollection', features: [] }

  positiveDensities.sort((a, b) => a - b)
  const minCutoff = Math.max(24, quantileSorted(positiveDensities, 0.18))
  const p20 = quantileSorted(positiveDensities, 0.2)
  const p98 = quantileSorted(positiveDensities, 0.98)
  const span = Math.max(1, p98 - p20)

  buckets.forEach((b) => {
    const popDensity = b.sumPop / normArea
    if (popDensity < minCutoff) return
    const lon = b.sumLon / b.count
    const lat = b.sumLat / b.count
    const t = Math.min(1, Math.max(0, (popDensity - p20) / span))
    const h = Math.round(6 + Math.pow(t, 2.45) * 172)
    out.push({
      type: 'Feature',
      properties: {
        __pop: Math.round(popDensity * 10) / 10,
        __t: Math.round(t * 1000) / 1000,
        __h: h,
      },
      geometry: {
        type: 'Polygon',
        coordinates: [[
          [lon - rx, lat - ry],
          [lon + rx, lat - ry],
          [lon + rx, lat + ry],
          [lon - rx, lat + ry],
          [lon - rx, lat - ry],
        ]],
      },
    })
  })

  return { type: 'FeatureCollection', features: out }
}

function buildShelterExtrusionGeoJson(
  sourceData: FeatureCollection,
  resultByShelterId: Map<string, AssignmentRow>,
  selectedShelterId: string | null,
  stressedSet: Set<string>,
  expandedSet: Set<string>,
  visibleBuiltIds: Set<string>,
  heightOverrides?: Map<string, number>,
  rippleMap?: Map<string, RippleSpec>,
  hoveredShelterId?: string | null,
  expandedTierMap?: Map<string, 1 | 2>,
): FeatureCollection {
  const features: Feature<Polygon>[] = []

  for (const feature of sourceData.features) {
    if (!feature.geometry || feature.geometry.type !== 'Point') continue
    const sid = String(feature.properties?.shelter_id ?? '')
    if (!sid || !visibleBuiltIds.has(sid)) continue
    const result = resultByShelterId.get(sid)
    const isStressed = stressedSet.has(sid)
    const isExpanded = expandedSet.has(sid)
    const isSelected = sid === selectedShelterId
    const isHovered = sid === hoveredShelterId
    const util = typeof result?.utilization === 'number' ? result.utilization : null
    const bucket: StatusBucket = isStressed
      ? 'damaged'
      : util !== null && util >= 0.995
        ? 'full'
        : util !== null && util >= 0.5
          ? 'amber'
          : util !== null
            ? 'ok'
            : 'unsolved'

    const origCap = Number(feature.properties?.capacity_persons_effective ?? feature.properties?.capacity_persons ?? 100)
    const solvedCap = typeof result?.capacity_persons === 'number' && result.capacity_persons > 0
      ? result.capacity_persons
      : null
    const capRaw = solvedCap ?? origCap
    const [lon, lat] = feature.geometry.coordinates as [number, number]

    const capNorm = Math.min(1, Math.max(0, (Math.min(capRaw, 8000) - 10) / 7990))
    const expansionTier = isExpanded && !isStressed ? (expandedTierMap?.get(sid) ?? null) : null
    const rm = isStressed
      ? Math.round(52 + capNorm * 7)
      : isExpanded
        ? Math.round((expansionTier === 2 ? 52 : 47) + capNorm * 7)
        : Math.round(routineCylinderRadius(capRaw))
    const targetH = targetShelterHeight(capRaw, util, isStressed, isExpanded, expansionTier)
    const animatedH = heightOverrides?.get(sid)
    const h = Math.max(60, Math.round((animatedH ?? targetH) + (isHovered ? 24 : 0)))

    const shaftColor = bucket === 'damaged'
      ? '#D92D20'
      : bucket === 'ok'
        ? '#0D9488'
        : bucket === 'amber'
          ? '#D97706'
          : bucket === 'full'
            ? '#253858'
            : '#31476B'

    const crownColor = bucket === 'damaged'
      ? '#FF4D3D'
      : bucket === 'ok'
        ? '#14B8A6'
        : bucket === 'amber'
          ? '#F59E0B'
          : bucket === 'full'
            ? '#3B5C94'
            : '#4C6894'

    // Dynamic hollow radar ripple ring at base while morphing
    const ripple = rippleMap?.get(sid)
    if (ripple && ripple.progress > 0.01 && ripple.progress < 0.99) {
      const rippleOuter = rm + 28 + ripple.progress * 112
      const ringThickness = Math.max(6, 18 * (1 - ripple.progress * 0.6))
      const rippleInner = Math.max(rm + 16, rippleOuter - ringThickness)
      const rippleH = Math.max(5, Math.round(22 * (1 - ripple.progress * 0.72)))
      const rippleColor = ripple.tone === 'damaged'
        ? '#EF4444'
        : ripple.tone === 'expanded'
          ? '#10B981'
          : '#2F6BFF'
      features.push({
        type: 'Feature',
        properties: { shelter_id: sid, __kind: 'morph-ripple', __base: 0, __h: rippleH, __color: rippleColor },
        geometry: makeRingPolygon(lon, lat, rippleInner, rippleOuter, 20),
      })
    }

    // 3D foreshortened selection or hover halo ring on ground plane
    if (isSelected) {
      features.push({
        type: 'Feature',
        properties: { shelter_id: sid, __kind: 'sel-ring', __base: 0, __h: 11, __color: '#111827' },
        geometry: makeCirclePolygon(lon, lat, rm + (isExpanded ? 70 : isStressed ? 64 : 34), 24),
      })
      features.push({
        type: 'Feature',
        properties: { shelter_id: sid, __kind: 'sel-gap', __base: 0, __h: 14, __color: '#FFFFFF' },
        geometry: makeCirclePolygon(lon, lat, rm + (isExpanded ? 59 : isStressed ? 53 : 24), 24),
      })
    } else if (isHovered) {
      features.push({
        type: 'Feature',
        properties: { shelter_id: sid, __kind: 'hover-ring', __base: 0, __h: 11, __color: '#2F6BFF' },
        geometry: makeCirclePolygon(lon, lat, rm + (isExpanded ? 68 : isStressed ? 62 : 32), 24),
      })
      features.push({
        type: 'Feature',
        properties: { shelter_id: sid, __kind: 'hover-gap', __base: 0, __h: 14, __color: '#FFFFFF' },
        geometry: makeCirclePolygon(lon, lat, rm + (isExpanded ? 57 : isStressed ? 51 : 23), 24),
      })
    }

    // 3D stepped base plinth rings across ALL buckets so every tower pops cleanly off golden terrain
    if (isExpanded && !isStressed) {
      features.push({
        type: 'Feature',
        properties: { shelter_id: sid, __kind: 'exp-outer', __base: 0, __h: 17, __color: '#0E7A65' },
        geometry: makeCirclePolygon(lon, lat, rm + 50, 24),
      })
      features.push({
        type: 'Feature',
        properties: { shelter_id: sid, __kind: 'exp-gap', __base: 0, __h: 21, __color: '#FFFFFF' },
        geometry: makeCirclePolygon(lon, lat, rm + 38, 24),
      })
      features.push({
        type: 'Feature',
        properties: { shelter_id: sid, __kind: 'exp-inner', __base: 0, __h: 26, __color: '#10B981' },
        geometry: makeCirclePolygon(lon, lat, rm + 26, 24),
      })
    } else if (isStressed) {
      features.push({
        type: 'Feature',
        properties: { shelter_id: sid, __kind: 'stress-outer', __base: 0, __h: 16, __color: '#D92D20' },
        geometry: makeCirclePolygon(lon, lat, rm + 54, 24),
      })
      features.push({
        type: 'Feature',
        properties: { shelter_id: sid, __kind: 'stress-gap', __base: 0, __h: 20, __color: '#FFFFFF' },
        geometry: makeCirclePolygon(lon, lat, rm + 41, 24),
      })
      features.push({
        type: 'Feature',
        properties: { shelter_id: sid, __kind: 'stress-ring', __base: 0, __h: 25, __color: '#EF4444' },
        geometry: makeCirclePolygon(lon, lat, rm + 28, 24),
      })
    } else {
      // Routine color-coded base plinth halo ring
      features.push({
        type: 'Feature',
        properties: { shelter_id: sid, __kind: 'base-ring', __base: 0, __h: 15, __color: shaftColor },
        geometry: makeCirclePolygon(lon, lat, rm + 18, 22),
      })
    }

    // Crisp white architectural rim plinth (lifts every shelter cleanly off terrain)
    const plinthTop = isExpanded || isStressed ? 34 : 24
    features.push({
      type: 'Feature',
      properties: {
        shelter_id: sid,
        __kind: 'plinth',
        __base: 0,
        __h: plinthTop,
        __color: '#FFFFFF',
      },
      geometry: makeCirclePolygon(lon, lat, rm + (isExpanded || isStressed ? 16 : 11), 22),
    })

    if (isExpanded && !isStressed) {
      // Double-crown pine expansion tower: base shaft -> white collar -> pine expansion tier -> white fillet -> emerald jewel cap
      const splitH = Math.max(plinthTop + 34, Math.round(plinthTop + (h - plinthTop) * 0.42))
      const upperFilletBase = Math.max(splitH + 36, h - 40)
      features.push({
        type: 'Feature',
        properties: { shelter_id: sid, __kind: 'shaft', __base: plinthTop - 2, __h: splitH, __color: shaftColor },
        geometry: makeCirclePolygon(lon, lat, rm, 22),
      })
      features.push({
        type: 'Feature',
        properties: { shelter_id: sid, __kind: 'band', __base: splitH, __h: splitH + 18, __color: '#FFFFFF' },
        geometry: makeCirclePolygon(lon, lat, rm + 4, 22),
      })
      features.push({
        type: 'Feature',
        properties: { shelter_id: sid, __kind: 'exp-tier', __base: splitH + 18, __h: upperFilletBase, __color: '#0E7A65' },
        geometry: makeCirclePolygon(lon, lat, rm + 3, 22),
      })
      features.push({
        type: 'Feature',
        properties: { shelter_id: sid, __kind: 'exp-fillet', __base: upperFilletBase, __h: upperFilletBase + 11, __color: '#FFFFFF' },
        geometry: makeCirclePolygon(lon, lat, rm + 5, 22),
      })
      features.push({
        type: 'Feature',
        properties: { shelter_id: sid, __kind: 'exp-cap', __base: upperFilletBase + 11, __h: h, __color: '#10B981' },
        geometry: makeCirclePolygon(lon, lat, rm + 2, 22),
      })
    } else if (isStressed) {
      // Deep crimson-vermilion alert lighthouse with white lower sleeve, bold upper collar, and luminous crimson beacon crown
      const bandH = Math.max(plinthTop + 80, h - 96)
      const capTop = h - 22
      features.push({
        type: 'Feature',
        properties: { shelter_id: sid, __kind: 'shaft-white-sleeve', __base: plinthTop - 2, __h: Math.min(180, bandH - 12), __color: '#FFFFFF' },
        geometry: makeCirclePolygon(lon, lat, rm + 5, 22),
      })
      features.push({
        type: 'Feature',
        properties: { shelter_id: sid, __kind: 'shaft', __base: plinthTop - 2, __h: bandH, __color: '#D92D20' },
        geometry: makeCirclePolygon(lon, lat, rm + 1, 22),
      })
      features.push({
        type: 'Feature',
        properties: { shelter_id: sid, __kind: 'stress-band', __base: bandH, __h: bandH + 24, __color: '#FFFFFF' },
        geometry: makeCirclePolygon(lon, lat, rm + 5, 22),
      })
      features.push({
        type: 'Feature',
        properties: { shelter_id: sid, __kind: 'stress-upper', __base: bandH + 24, __h: Math.max(bandH + 40, capTop), __color: '#D92D20' },
        geometry: makeCirclePolygon(lon, lat, rm + 3, 22),
      })
      features.push({
        type: 'Feature',
        properties: { shelter_id: sid, __kind: 'stress-cap', __base: Math.max(bandH + 40, capTop), __h: h, __color: '#FF5A4E' },
        geometry: makeCirclePolygon(lon, lat, rm + 1, 22),
      })
    } else {
      // Prominent crowned routine architectural tower: shaft -> bright #FFFFFF collar -> luminous crown cap
      const collarBase = Math.max(plinthTop + 48, h - 62)
      const collarTop = collarBase + 22
      const finialBase = Math.max(collarTop + 14, h - 20)
      features.push({
        type: 'Feature',
        properties: {
          shelter_id: sid,
          __kind: 'shaft',
          __base: plinthTop - 2,
          __h: collarBase,
          __color: shaftColor,
        },
        geometry: makeCirclePolygon(lon, lat, rm, 22),
      })
      features.push({
        type: 'Feature',
        properties: {
          shelter_id: sid,
          __kind: 'collar',
          __base: collarBase,
          __h: collarTop,
          __color: '#FFFFFF',
        },
        geometry: makeCirclePolygon(lon, lat, rm + 5, 22),
      })
      features.push({
        type: 'Feature',
        properties: {
          shelter_id: sid,
          __kind: 'crown',
          __base: collarTop,
          __h: finialBase,
          __color: crownColor,
        },
        geometry: makeCirclePolygon(lon, lat, rm + 1, 22),
      })
      features.push({
        type: 'Feature',
        properties: {
          shelter_id: sid,
          __kind: 'finial',
          __base: finialBase,
          __h: h,
          __color: isHovered ? '#60A5FA' : (bucket === 'full' || bucket === 'unsolved' ? '#FFFFFF' : crownColor),
        },
        geometry: makeCirclePolygon(lon, lat, rm - 1, 20),
      })
    }
  }

  return { type: 'FeatureCollection', features }
}

function buildProposedCatchmentGeoJson(
  items: ProposedCalloutItem[],
  selectedId: string | null,
  hoveredId: string | null,
): FeatureCollection {
  const features: Feature<Polygon>[] = items.map((item) => ({
    type: 'Feature',
    properties: {
      site_id: item.siteId,
      __ftype: item.facilityType,
      __is_focus: item.siteId === selectedId || item.siteId === hoveredId,
    },
    geometry: makeCirclePolygon(item.lon, item.lat, Math.max(120, item.catchmentRadiusM), 36),
  }))
  return { type: 'FeatureCollection', features }
}

function buildProposedRingsGeoJson(
  items: ProposedCalloutItem[],
  selectedId: string | null,
  hoveredId: string | null,
): FeatureCollection {
  const features: Feature<Polygon>[] = []
  for (const item of items) {
    const isSel = item.siteId === selectedId
    const isHov = item.siteId === hoveredId
    const rm = item.radiusM
    features.push({
      type: 'Feature',
      properties: { site_id: item.siteId, __kind: 'ring-outer', __ftype: item.facilityType },
      geometry: makeCirclePolygon(item.lon, item.lat, rm + 42, 28),
    })
    features.push({
      type: 'Feature',
      properties: { site_id: item.siteId, __kind: 'ring-inner', __ftype: item.facilityType },
      geometry: makeCirclePolygon(item.lon, item.lat, rm + 20, 28),
    })
    if (isSel || isHov) {
      features.push({
        type: 'Feature',
        properties: {
          site_id: item.siteId,
          __kind: 'ring-focus',
          __color: isSel ? '#111827' : '#2F6BFF',
        },
        geometry: makeCirclePolygon(item.lon, item.lat, rm + 58, 28),
      })
    }
  }
  return { type: 'FeatureCollection', features }
}

function buildProposed2DGeoJson(
  items: ProposedCalloutItem[],
  selectedId: string | null,
  hoveredId: string | null,
): FeatureCollection {
  return {
    type: 'FeatureCollection',
    features: items.map((item) => ({
      type: 'Feature',
      properties: {
        site_id: item.siteId,
        __ftype: item.facilityType,
        __r: item.radius2d,
        __halo_r: item.radius2d + 5.8,
        __is_focus: item.siteId === selectedId || item.siteId === hoveredId,
      },
      geometry: {
        type: 'Point',
        coordinates: [item.lon, item.lat],
      },
    })),
  }
}

function buildProposed3DGeoJson(
  items: ProposedCalloutItem[],
  heightOverrides?: Map<string, number>,
  rippleMap?: Map<string, ProposedRippleSpec>,
  hoveredId?: string | null,
  selectedId?: string | null,
): FeatureCollection {
  const features: Feature<Polygon>[] = []
  for (const item of items) {
    const isHovered = item.siteId === hoveredId
    const isSelected = item.siteId === selectedId
    const isPerm = item.facilityType === 'permanent'
    const rm = item.radiusM
    const rawH = heightOverrides?.get(item.siteId) ?? item.targetH
    // Cool Blueprint Dual-Tone Spectrum: Royal Violet-Indigo (permanent) + Electric Sky-Cyan (temporary) — zero warm amber clash with WorldPop heatmap
    const shaftColor = isPerm ? '#6D28D9' : '#0284C7'
    const ringBright = isPerm ? '#A78BFA' : '#38BDF8'
    const capColor = isHovered
      ? (isPerm ? '#C4B5FD' : '#7DD3FC')
      : ringBright
    const jewelColor = isPerm ? '#EDE9FE' : '#E0F2FE'

    // Expanding hollow violet/cyan blueprint radar ripple during 0 -> targetH rise
    const ripple = rippleMap?.get(item.siteId)
    if (ripple && ripple.progress > 0.01 && ripple.progress < 0.99) {
      const rippleOuter = rm + 32 + ripple.progress * 124
      const ringThickness = Math.max(6, 18 * (1 - ripple.progress * 0.58))
      const rippleInner = Math.max(rm + 18, rippleOuter - ringThickness)
      const rippleH = Math.max(5, Math.round(24 * (1 - ripple.progress * 0.72)))
      features.push({
        type: 'Feature',
        properties: { site_id: item.siteId, __part: 'ripple', __base: 0, __h: rippleH, __color: ringBright },
        geometry: makeRingPolygon(item.lon, item.lat, rippleInner, rippleOuter, 20),
      })
    }

    // Selection or hover 3D ground ring
    if (isSelected) {
      features.push({
        type: 'Feature',
        properties: { site_id: item.siteId, __part: 'plinth', __base: 0, __h: 12, __color: '#111827' },
        geometry: makeRingPolygon(item.lon, item.lat, rm + 46, rm + 58, 24),
      })
    } else if (isHovered) {
      features.push({
        type: 'Feature',
        properties: { site_id: item.siteId, __part: 'plinth', __base: 0, __h: 12, __color: '#2F6BFF' },
        geometry: makeRingPolygon(item.lon, item.lat, rm + 44, rm + 55, 24),
      })
    }

    // Double concentric luminous blueprint ground rings + crisp white ground contrast separator (rm+16..28)
    features.push({
      type: 'Feature',
      properties: { site_id: item.siteId, __part: 'plinth', __base: 0, __h: 11, __color: ringBright },
      geometry: makeRingPolygon(item.lon, item.lat, rm + 29, rm + 40, 24),
    })
    features.push({
      type: 'Feature',
      properties: { site_id: item.siteId, __part: 'plinth', __base: 0, __h: 14, __color: '#FFFFFF' },
      geometry: makeRingPolygon(item.lon, item.lat, rm + 16, rm + 28, 24),
    })
    features.push({
      type: 'Feature',
      properties: { site_id: item.siteId, __part: 'plinth', __base: 0, __h: 17, __color: shaftColor },
      geometry: makeRingPolygon(item.lon, item.lat, rm + 8, rm + 16, 24),
    })

    if (rawH < 8) continue

    const h = Math.max(26, Math.round(rawH + (isHovered ? 24 : 0)))
    const shaftTop = Math.max(14, Math.round(h * 0.86))
    // Levitating air gap (h*0.86 -> h*0.90) + mid-shaft white blueprint collar (~52% height) + white-rimmed floating crown cap
    const capBase = Math.max(shaftTop + (h >= 80 ? 6 : 2), Math.round(h * 0.9))
    const capRimTop = Math.min(h - 6, capBase + 10)
    const capTop = Math.max(capRimTop + 10, h)
    const jewelBase = Math.max(capRimTop, capTop - 8)

    if (h >= 120) {
      const midBase = Math.round(h * 0.51)
      const midTop = Math.min(shaftTop - 10, midBase + 9)
      features.push({
        type: 'Feature',
        properties: { site_id: item.siteId, __part: 'body', __base: 6, __h: midBase, __color: shaftColor },
        geometry: makeCirclePolygon(item.lon, item.lat, rm, 24),
      })
      features.push({
        type: 'Feature',
        properties: { site_id: item.siteId, __part: 'cap', __base: midBase, __h: midTop, __color: '#FFFFFF' },
        geometry: makeCirclePolygon(item.lon, item.lat, rm + 3, 24),
      })
      features.push({
        type: 'Feature',
        properties: { site_id: item.siteId, __part: 'body', __base: midTop, __h: shaftTop, __color: shaftColor },
        geometry: makeCirclePolygon(item.lon, item.lat, rm, 24),
      })
    } else {
      features.push({
        type: 'Feature',
        properties: { site_id: item.siteId, __part: 'body', __base: 6, __h: shaftTop, __color: shaftColor },
        geometry: makeCirclePolygon(item.lon, item.lat, rm, 24),
      })
    }

    if (h >= 80) {
      features.push({
        type: 'Feature',
        properties: { site_id: item.siteId, __part: 'cap', __base: capBase, __h: capRimTop, __color: '#FFFFFF' },
        geometry: makeCirclePolygon(item.lon, item.lat, rm + 5, 24),
      })
    }
    features.push({
      type: 'Feature',
      properties: { site_id: item.siteId, __part: 'cap', __base: h >= 80 ? capRimTop : capBase, __h: capTop, __color: capColor },
      geometry: makeCirclePolygon(item.lon, item.lat, rm + 2, 24),
    })
    features.push({
      type: 'Feature',
      properties: { site_id: item.siteId, __part: 'cap', __base: jewelBase, __h: capTop + 3, __color: jewelColor },
      geometry: makeCirclePolygon(item.lon, item.lat, Math.max(14, rm - 7), 20),
    })
  }
  return { type: 'FeatureCollection', features }
}

function removeProposedMapLayers(map: MapLibreMap) {
  for (const lid of PROPOSED_LAYER_IDS) {
    if (map.getLayer(lid)) map.removeLayer(lid)
  }
  for (const sid of PROPOSED_SOURCE_IDS) {
    if (map.getSource(sid)) map.removeSource(sid)
  }
}

function orderProposedLayers(map: MapLibreMap) {
  const groundAnchor = [
    'sp-layer-sp-source-shelter_capacity-pulse',
    'sp-layer-sp-source-shelter_capacity-circle',
    'sp-layer-sp-source-population_3d-extrusion',
    'sp-layer-sp-source-shelter_3d-extrusion',
  ].find((id) => Boolean(map.getLayer(id)))

  for (const lid of ['sp-proposed-layer-catchment-fill', 'sp-proposed-layer-catchment-stroke']) {
    if (map.getLayer(lid)) {
      if (groundAnchor) map.moveLayer(lid, groundAnchor)
      else map.moveLayer(lid)
    }
  }

  const extrusionAnchor = [
    'sp-layer-sp-source-population_3d-extrusion',
    'sp-layer-sp-source-shelter_3d-extrusion',
  ].find((id) => Boolean(map.getLayer(id)))

  for (const lid of [
    'sp-proposed-layer-ring-outer',
    'sp-proposed-layer-ring-inner',
    'sp-proposed-layer-ring-focus',
    'sp-proposed-layer-2d-halo',
    'sp-proposed-layer-2d-circle',
    'sp-proposed-layer-2d-core',
  ]) {
    if (map.getLayer(lid)) {
      if (extrusionAnchor) map.moveLayer(lid, extrusionAnchor)
      else map.moveLayer(lid)
    }
  }

  for (const lid of [
    'sp-proposed-layer-3d-ripple',
    'sp-proposed-layer-3d-plinth',
    'sp-proposed-layer-3d-body',
    'sp-proposed-layer-3d-cap',
  ]) {
    if (map.getLayer(lid)) map.moveLayer(lid)
  }
}

function buildBasemapStyle(style: BasemapStyle, tiandituToken: string): maplibregl.StyleSpecification {
  if (style === 'tianditu' && tiandituToken.trim()) {
    const tk = encodeURIComponent(tiandituToken.trim())
    return {
      version: 8,
      sources: {
        'tdt-vec': {
          type: 'raster',
          tiles: [
            `https://t0.tianditu.gov.cn/vec_w/wmts?SERVICE=WMTS&REQUEST=GetTile&VERSION=1.0.0&LAYER=vec&STYLE=default&TILEMATRIXSET=w&FORMAT=tiles&TILEMATRIX={z}&TILEROW={y}&TILECOL={x}&tk=${tk}`,
            `https://t1.tianditu.gov.cn/vec_w/wmts?SERVICE=WMTS&REQUEST=GetTile&VERSION=1.0.0&LAYER=vec&STYLE=default&TILEMATRIXSET=w&FORMAT=tiles&TILEMATRIX={z}&TILEROW={y}&TILECOL={x}&tk=${tk}`,
          ],
          tileSize: 256,
          attribution: '© 天地图 · CGCS2000',
        },
        'tdt-cva': {
          type: 'raster',
          tiles: [
            `https://t0.tianditu.gov.cn/cva_w/wmts?SERVICE=WMTS&REQUEST=GetTile&VERSION=1.0.0&LAYER=cva&STYLE=default&TILEMATRIXSET=w&FORMAT=tiles&TILEMATRIX={z}&TILEROW={y}&TILECOL={x}&tk=${tk}`,
            `https://t1.tianditu.gov.cn/cva_w/wmts?SERVICE=WMTS&REQUEST=GetTile&VERSION=1.0.0&LAYER=cva&STYLE=default&TILEMATRIXSET=w&FORMAT=tiles&TILEMATRIX={z}&TILEROW={y}&TILECOL={x}&tk=${tk}`,
          ],
          tileSize: 256,
        },
      },
      layers: [
        { id: 'background', type: 'background', paint: { 'background-color': '#F4F6F9' } },
        { id: 'basemap-vec', type: 'raster', source: 'tdt-vec', paint: { 'raster-opacity': 0.98, 'raster-saturation': -0.2 } },
        { id: 'basemap-cva', type: 'raster', source: 'tdt-cva', paint: { 'raster-opacity': 0.96, 'raster-saturation': -0.18 } },
      ],
    }
  }
  if (style === 'arcgis_street') {
    return {
      version: 8,
      sources: {
        'arcgis-street': {
          type: 'raster',
          tiles: [
            'https://server.arcgisonline.com/ArcGIS/rest/services/World_Street_Map/MapServer/tile/{z}/{y}/{x}',
          ],
          tileSize: 256,
          maxzoom: 17,
          attribution: '© Esri · WGS84',
        },
      },
      layers: [
        { id: 'background', type: 'background', paint: { 'background-color': '#F4F6F9' } },
        {
          id: 'basemap-arcgis-street',
          type: 'raster',
          source: 'arcgis-street',
          paint: { 'raster-opacity': 0.98, 'raster-saturation': -0.22 },
        },
      ],
    }
  }
  if (style === 'amap_light') {
    return {
      version: 8,
      sources: {
        'amap-standard': {
          type: 'raster',
          tiles: [
            'https://webrd01.is.autonavi.com/appmaptile?lang=zh_cn&size=1&scale=2&style=8&x={x}&y={y}&z={z}',
            'https://webrd02.is.autonavi.com/appmaptile?lang=zh_cn&size=1&scale=2&style=8&x={x}&y={y}&z={z}',
            'https://webrd03.is.autonavi.com/appmaptile?lang=zh_cn&size=1&scale=2&style=8&x={x}&y={y}&z={z}',
            'https://webrd04.is.autonavi.com/appmaptile?lang=zh_cn&size=1&scale=2&style=8&x={x}&y={y}&z={z}',
          ],
          tileSize: 256,
          maxzoom: 18,
          attribution: '© 高德地图 · 前端实时 WGS84→GCJ02 纠偏',
        },
      },
      layers: [
        { id: 'background', type: 'background', paint: { 'background-color': '#F4F6F9' } },
        {
          id: 'basemap-amap',
          type: 'raster',
          source: 'amap-standard',
          paint: {
            'raster-opacity': 0.99,
            'raster-saturation': -0.25,
            'raster-contrast': 0.02,
            'raster-brightness-min': 0.04,
            'raster-brightness-max': 1,
          },
        },
      ],
    }
  }
  return {
    version: 8,
    sources: {},
    layers: [{ id: 'background', type: 'background', paint: { 'background-color': '#F4F6F9' } }],
  }
}

function featureBounds(collection: FeatureCollection): [[number, number], [number, number]] | null {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity
  const visit = (coords: unknown) => {
    if (!Array.isArray(coords)) return
    if (coords.length >= 2 && typeof coords[0] === 'number' && typeof coords[1] === 'number') {
      minX = Math.min(minX, coords[0]); maxX = Math.max(maxX, coords[0])
      minY = Math.min(minY, coords[1]); maxY = Math.max(maxY, coords[1])
      return
    }
    coords.forEach(visit)
  }
  collection.features.forEach((feature) => {
    if (feature.geometry && 'coordinates' in feature.geometry) visit(feature.geometry.coordinates)
  })
  return Number.isFinite(minX) ? [[minX, minY], [maxX, maxY]] : null
}

function urbanOverviewBounds(
  shelterData: FeatureCollection | undefined,
  boundaryData: FeatureCollection | undefined,
): [[number, number], [number, number]] | null {
  if (shelterData) {
    const raw = featureBounds(shelterData)
    if (raw) {
      const dx = raw[1][0] - raw[0][0]
      const dy = raw[1][1] - raw[0][1]
      if (Math.max(dx, dy) > 0.12) {
        const pts: [number, number][] = []
        for (const f of shelterData.features) {
          if (f.geometry?.type === 'Point') {
            const [lon, lat] = f.geometry.coordinates as [number, number]
            if (Number.isFinite(lon) && Number.isFinite(lat)) pts.push([lon, lat])
          }
        }
        if (pts.length >= 8) {
          const xs = pts.map((p) => p[0]).sort((a, b) => a - b)
          const ys = pts.map((p) => p[1]).sort((a, b) => a - b)
          const q1x = quantileSorted(xs, 0.25), q3x = quantileSorted(xs, 0.75)
          const q1y = quantileSorted(ys, 0.25), q3y = quantileSorted(ys, 0.75)
          const iqrX = Math.max(0.015, q3x - q1x)
          const iqrY = Math.max(0.015, q3y - q1y)
          const core = pts.filter(
            ([x, y]) =>
              x >= q1x - iqrX * 1.8 && x <= q3x + iqrX * 1.8 &&
              y >= q1y - iqrY * 1.8 && y <= q3y + iqrY * 1.8,
          )
          if (core.length >= Math.ceil(pts.length * 0.6)) {
            let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity
            for (const [x, y] of core) {
              if (x < minX) minX = x
              if (x > maxX) maxX = x
              if (y < minY) minY = y
              if (y > maxY) maxY = y
            }
            const pad = 0.0035
            return [[minX - pad, minY - pad], [maxX + pad, maxY + pad]]
          }
        }
      }
      return raw
    }
  }
  return boundaryData ? featureBounds(boundaryData) : null
}

function paintFor(layer: LayerInfo | undefined, id: string, sourceId: string, is3DMode: boolean) {
  if (id === 'population_3d') {
    return [{
      id: `${sourceId}-extrusion`,
      source: sourceId,
      type: 'fill-extrusion' as const,
      paint: {
        'fill-extrusion-height': ['get', '__h'],
        'fill-extrusion-base': 0,
        'fill-extrusion-opacity': 0.72,
        'fill-extrusion-vertical-gradient': true,
        'fill-extrusion-color': [
          'interpolate', ['linear'], ['get', '__t'],
          0, '#FEFCE8',
          0.32, '#FEF08A',
          0.58, '#FDE047',
          0.82, '#F59E0B',
          1.0, '#F2852E',
        ],
      },
    }]
  }
  if (id === 'shelter_3d') {
    return [{
      id: `${sourceId}-extrusion`,
      source: sourceId,
      type: 'fill-extrusion' as const,
      paint: {
        'fill-extrusion-height': ['get', '__h'],
        'fill-extrusion-base': ['get', '__base'],
        'fill-extrusion-color': ['get', '__color'],
        'fill-extrusion-opacity': 0.94,
        'fill-extrusion-vertical-gradient': true,
      },
    }]
  }
  if (id === 'population_heatmap') {
    return [{
      id: `${sourceId}-heat`,
      source: sourceId,
      type: 'heatmap' as const,
      paint: {
        'heatmap-weight': ['interpolate', ['linear'], ['coalesce', ['to-number', ['get', 'pop_est']], 0], 0, 0.04, 65, 0.52, 165, 1],
        'heatmap-intensity': ['interpolate', ['linear'], ['zoom'], 10, 0.82, 15, 1.4],
        'heatmap-radius': ['interpolate', ['linear'], ['zoom'], 10, 10, 15, 26],
        'heatmap-opacity': 0.45,
        'heatmap-color': [
          'interpolate', ['linear'], ['heatmap-density'],
          0, 'rgba(254, 249, 195, 0)',
          0.18, 'rgba(254, 240, 138, 0.34)',
          0.4, 'rgba(253, 224, 71, 0.5)',
          0.64, 'rgba(251, 191, 36, 0.64)',
          0.85, 'rgba(249, 115, 22, 0.74)',
          1, 'rgba(234, 88, 12, 0.82)',
        ],
      },
    }]
  }
  if (id === 'population_grid') {
    return [{
      id: `${sourceId}-pts`,
      source: sourceId,
      type: 'circle' as const,
      paint: {
        'circle-radius': ['interpolate', ['linear'], ['zoom'], 10.5, 1.1, 13, 2.0, 15.5, 3.3],
        'circle-color': [
          'interpolate', ['linear'], ['coalesce', ['to-number', ['get', 'pop_est']], 0],
          0, '#FDE68A',
          25, '#FBBF24',
          75, '#F59E0B',
          150, '#EA580C',
        ],
        'circle-opacity': 0.65,
      },
    }]
  }
  if (id === 'boundary') {
    return [
      { id: `${sourceId}-line`, source: sourceId, type: 'line' as const, paint: { 'line-color': '#334155', 'line-width': 1.45, 'line-opacity': 0.65, 'line-dasharray': [5, 3] } },
    ]
  }
  if (id === 'analysis_area' || id === 'network_buffer') {
    return [
      { id: `${sourceId}-line`, source: sourceId, type: 'line' as const, paint: { 'line-color': '#94A3B8', 'line-width': 1.0, 'line-opacity': 0.45, 'line-dasharray': [2, 2] } },
    ]
  }
  if (id === 'road_edges') {
    return [{
      id: `${sourceId}-line`,
      source: sourceId,
      type: 'line' as const,
      paint: {
        'line-color': '#64748B',
        'line-width': ['interpolate', ['linear'], ['zoom'], 10, 0.45, 13, 0.9, 15, 1.4],
        'line-opacity': 0.44,
      },
    }]
  }
  if (id.startsWith('coverage_')) {
    return [{
      id: `${sourceId}-pts`,
      source: sourceId,
      type: 'circle' as const,
      filter: ['==', ['get', 'covered'], true],
      paint: {
        'circle-radius': ['interpolate', ['linear'], ['zoom'], 10, 1.5, 13, 2.7, 15, 4.1],
        'circle-color': '#0E7A65',
        'circle-opacity': 0.38,
      },
    }]
  }
  if (id.startsWith('access_gaps_')) {
    return [{
      id: `${sourceId}-pts`,
      source: sourceId,
      type: 'circle' as const,
      paint: {
        'circle-radius': ['interpolate', ['linear'], ['zoom'], 10, 1.4, 13, 2.35, 15, 3.6],
        'circle-color': '#3B527E',
        'circle-opacity': 0.58,
      },
    }]
  }
  if (layer?.geometry_type?.toLowerCase().includes('polygon')) {
    return [
      { id: `${sourceId}-line`, source: sourceId, type: 'line' as const, paint: { 'line-color': '#475569', 'line-width': 1.1, 'line-opacity': 0.5 } },
    ]
  }
  const isShelter = id === 'shelter_capacity' || id === 'shelters'
  if (isShelter) {
    return [
      {
        id: `${sourceId}-pulse`,
        source: sourceId,
        type: 'circle' as const,
        filter: ['==', ['get', '__is_stressed'], true],
        paint: {
          'circle-radius': ['get', '__pulse_r'],
          'circle-color': 'rgba(217, 71, 43, 0.16)',
          'circle-opacity': 0.88,
          'circle-stroke-color': '#D9472B',
          'circle-stroke-width': 3.5,
          'circle-stroke-opacity': 0.4,
        },
      },
      {
        id: `${sourceId}-expanded-outer`,
        source: sourceId,
        type: 'circle' as const,
        filter: ['==', ['get', '__is_expanded'], true],
        paint: {
          'circle-radius': ['get', '__exp_outer_r'],
          'circle-color': 'rgba(255, 255, 255, 0.94)',
          'circle-stroke-color': '#0E7A65',
          'circle-stroke-width': 1.5,
          'circle-stroke-opacity': 0.92,
        },
      },
      {
        id: `${sourceId}-expanded-inner`,
        source: sourceId,
        type: 'circle' as const,
        filter: ['==', ['get', '__is_expanded'], true],
        paint: {
          'circle-radius': ['get', '__exp_inner_r'],
          'circle-color': 'rgba(14, 122, 101, 0.15)',
          'circle-stroke-color': '#0E7A65',
          'circle-stroke-width': 1.9,
        },
      },
      {
        id: `${sourceId}-stressed-ring`,
        source: sourceId,
        type: 'circle' as const,
        filter: ['==', ['get', '__is_stressed'], true],
        paint: {
          'circle-radius': ['get', '__stress_r'],
          'circle-color': 'rgba(255, 255, 255, 0.9)',
          'circle-stroke-color': '#D9472B',
          'circle-stroke-width': 2.1,
        },
      },
      {
        id: `${sourceId}-selected-ring`,
        source: sourceId,
        type: 'circle' as const,
        filter: ['==', ['get', '__is_selected'], true],
        paint: {
          'circle-radius': ['get', '__sel_r'],
          'circle-color': 'rgba(17, 24, 39, 0.06)',
          'circle-stroke-color': '#111827',
          'circle-stroke-width': 2.3,
        },
      },
      {
        id: `${sourceId}-circle`,
        source: sourceId,
        type: 'circle' as const,
        paint: {
          'circle-radius': ['get', '__r'],
          'circle-color': [
            'match',
            ['get', '__status_bucket'],
            'damaged', '#D92D20',
            'full', '#253858',
            'amber', '#D97706',
            'ok', '#0D9488',
            '#31476B',
          ],
          'circle-stroke-color': '#FFFFFF',
          'circle-stroke-width': is3DMode ? 0 : 2.2,
          'circle-opacity': is3DMode ? 0 : 0.95,
        },
      },
    ]
  }
  return [{
    id: `${sourceId}-circle`,
    source: sourceId,
    type: 'circle' as const,
    paint: { 'circle-radius': 2.5, 'circle-color': '#475569', 'circle-opacity': 0.6 },
  }]
}

function enrichShelterFeatures(
  sourceData: FeatureCollection,
  resultByShelterId: Map<string, AssignmentRow>,
  selectedShelterId: string | null,
  stressedSet: Set<string>,
  expandedSet: Set<string>,
  visibleBuiltIds: Set<string>,
): FeatureCollection {
  return {
    ...sourceData,
    features: sourceData.features
      .filter((feature) => visibleBuiltIds.has(String(feature.properties?.shelter_id ?? '')))
      .map((feature) => {
        const sid = String(feature.properties?.shelter_id ?? '')
        const result = sid ? resultByShelterId.get(sid) : undefined
        const isStressed = stressedSet.has(sid)
        const isExpanded = expandedSet.has(sid)
        const isSelected = sid === selectedShelterId
        const solvedCap = typeof result?.capacity_persons === 'number' && result.capacity_persons > 0
          ? result.capacity_persons
          : null
        const capRaw = solvedCap ?? Number(feature.properties?.capacity_persons_effective ?? feature.properties?.capacity_persons ?? 100)
        const baseR = baseShelterRadius(capRaw)
        const r = isStressed || isExpanded ? baseR + 1.2 : baseR
        const util = typeof result?.utilization === 'number' ? result.utilization : null
        const bucket: StatusBucket = isStressed
          ? 'damaged'
          : util !== null && util >= 0.995
            ? 'full'
            : util !== null && util >= 0.5
              ? 'amber'
              : util !== null
                ? 'ok'
                : 'unsolved'
        const selOffset = isExpanded ? 11.2 : isStressed ? 8.2 : 5.0
        return {
          ...feature,
          properties: {
            ...feature.properties,
            ...(result ? { __result_load: result.load_persons, __result_util: result.utilization } : {}),
            __status_bucket: bucket,
            __is_selected: isSelected,
            __is_stressed: isStressed,
            __is_expanded: isExpanded,
            __r: r,
            __stress_r: r + 4.8,
            __pulse_r: r + 7.6,
            __exp_inner_r: r + 4.4,
            __exp_outer_r: r + 8.4,
            __sel_r: r + selOffset,
          },
        }
      }),
  }
}

export function MapView({
  region,
  shelters,
  activeLayers,
  onActiveLayersChange,
  resultRows = [],
  expandedShelterIds = [],
  proposedShelters = [],
}: Props) {
  const container = useRef<HTMLDivElement>(null)
  const mapRef = useRef<MapLibreMap | null>(null)
  const [mapReady, setMapReady] = useState(false)
  const [styleRevision, setStyleRevision] = useState(0)
  const [layerData, setLayerData] = useState<Record<string, GeoJSON.FeatureCollection>>({})
  const [loadedRegionId, setLoadedRegionId] = useState(region.region_id)
  const [loadErrors, setLoadErrors] = useState<Record<string, string>>({})
  const [loadingAssets, setLoadingAssets] = useState<string[]>([])
  const [tileFallbackNotice, setTileFallbackNotice] = useState(false)
  const [layerPanelOpen, setLayerPanelOpen] = useState(false)
  const [filterPanelOpen, setFilterPanelOpen] = useState(false)
  const [filterQuery, setFilterQuery] = useState('')
  const [pop3dEnabled, setPop3dEnabled] = useState(true)
  const [catchmentEnabled, setCatchmentEnabled] = useState(true)
  const [heatmapOpacity, setHeatmapOpacity] = useState(0.45)
  const [showBuiltMaster, setShowBuiltMaster] = useState(true)
  const [hiddenBuckets, setHiddenBuckets] = useState<Set<'ok' | 'amber' | 'full' | 'damaged'>>(() => new Set())
  const [showExpandedBucket, setShowExpandedBucket] = useState(true)
  const [showVirtualPerm, setShowVirtualPerm] = useState(true)
  const [showVirtualTemp, setShowVirtualTemp] = useState(true)
  const [visibleScales, setVisibleScales] = useState<Set<ScaleTier>>(() => new Set<ScaleTier>(['large', 'medium', 'small']))
  const [hiddenVenueIds, setHiddenVenueIds] = useState<Set<string>>(() => new Set())
  const [pillHoveredId, setPillHoveredId] = useState<string | null>(null)
  const [canvasHoveredId, setCanvasHoveredId] = useState<string | null>(null)
  const hoveredShelterId = pillHoveredId ?? canvasHoveredId
  const fittedRegionRef = useRef<string | null>(null)

  const calloutLayerRef = useRef<HTMLDivElement>(null)
  const calloutRefs = useRef<Map<string, { root: HTMLButtonElement; pillEl: HTMLSpanElement | null; valEl: HTMLSpanElement | null; deltaEl: HTMLSpanElement | null; stemEl: HTMLSpanElement | null }>>(new Map())
  const lastStemBySidRef = useRef<Map<string, number>>(new Map())
  const lastDxBySidRef = useRef<Map<string, number>>(new Map())
  const lastBelowBySidRef = useRef<Map<string, boolean>>(new Map())
  const currentHeightsRef = useRef<Map<string, number>>(new Map())
  const currentValuesRef = useRef<Map<string, number>>(new Map())
  const prevTargetValuesRef = useRef<Map<string, number>>(new Map())
  const prevStatusRef = useRef<Map<string, { stressed: boolean; expanded: boolean; bucket: StatusBucket; hadResult: boolean }>>(new Map())
  const rippleMapRef = useRef<Map<string, RippleSpec>>(new Map())
  const deltaFlashRef = useRef<Map<string, { delta: number; expiresAt: number }>>(new Map())
  const morphingIdsRef = useRef<Set<string>>(new Set())
  const morphRafRef = useRef<number>(0)
  const deltaTimerRef = useRef<number>(0)
  const lastMorphedRegionRef = useRef<string | null>(null)

  const proposedHeightsRef = useRef<Map<string, number>>(new Map())
  const proposedValuesRef = useRef<Map<string, number>>(new Map())
  const proposedRipplesRef = useRef<Map<string, ProposedRippleSpec>>(new Map())
  const proposedMorphIdsRef = useRef<Set<string>>(new Set())
  const proposedRafRef = useRef<number>(0)
  const lastProposedSigRef = useRef<string>('')
  const prevProposedResetSigRef = useRef<string>('')
  const lastUnhideFlySeqRef = useRef<number>(0)
  const syncCalloutPositionsRef = useRef<() => void>(() => {})

  const visibleBucketSet = useMemo(() => {
    const next = new Set<StatusBucket>(['ok', 'amber', 'full', 'damaged'])
    hiddenBuckets.forEach((b) => next.delete(b))
    return next
  }, [hiddenBuckets])

  const toggleBucket = (bucket: 'ok' | 'amber' | 'full' | 'damaged') => {
    setShowBuiltMaster(true)
    setHiddenBuckets((prev) => {
      const next = new Set(prev)
      if (next.has(bucket)) next.delete(bucket)
      else next.add(bucket)
      return next
    })
  }

  const toggleScalePill = (tier: ScaleTier) => {
    setVisibleScales((prev) => {
      // Intuitive solo-select when all 3 scales are active
      if (prev.size === 3) return new Set<ScaleTier>([tier])
      const next = new Set(prev)
      if (next.has(tier)) {
        next.delete(tier)
        if (next.size === 0) return new Set<ScaleTier>(['large', 'medium', 'small'])
      } else {
        next.add(tier)
      }
      return next
    })
  }

  const toggleColdScaleGroup = (group: 'large' | 'midsmall') => {
    setShowBuiltMaster(true)
    setVisibleScales((prev) => {
      const next = new Set(prev)
      if (group === 'large') {
        if (next.has('large')) next.delete('large')
        else next.add('large')
      } else {
        const hasAny = next.has('medium') || next.has('small')
        if (hasAny) {
          next.delete('medium')
          next.delete('small')
        } else {
          next.add('medium')
          next.add('small')
        }
      }
      return next
    })
  }

  const resetAllFilters = useCallback(() => {
    setShowBuiltMaster(true)
    setHiddenBuckets(new Set())
    setShowExpandedBucket(true)
    setShowVirtualPerm(true)
    setShowVirtualTemp(true)
    setVisibleScales(new Set<ScaleTier>(['large', 'medium', 'small']))
    setHiddenVenueIds(new Set())
    setFilterQuery('')
  }, [])

  const toggleLayerPanel = () => {
    setLayerPanelOpen((v) => {
      const next = !v
      if (next) setFilterPanelOpen(false)
      return next
    })
  }

  const toggleFilterPanel = () => {
    setFilterPanelOpen((v) => {
      const next = !v
      if (next) setLayerPanelOpen(false)
      return next
    })
  }

  const basemapStyle = useWorkspace((s) => s.basemapStyle)
  const setBasemapStyle = useWorkspace((s) => s.setBasemapStyle)
  const tiandituToken = useWorkspace((s) => s.tiandituToken)
  const selectedShelterId = useWorkspace((s) => s.selectedShelterId)
  const setSelectedShelterId = useWorkspace((s) => s.setSelectedShelterId)
  const flyToTarget = useWorkspace((s) => s.flyToTarget)
  const mapCamera = useWorkspace((s) => s.mapCamera)
  const is3D = useWorkspace((s) => s.is3D ?? true)
  const setIs3D = useWorkspace((s) => s.setIs3D)
  const toggle3D = useWorkspace((s) => s.toggle3D)
  const agentOpen = useWorkspace((s) => s.agentOpen ?? false)
  const stressedShelterIds = useWorkspace((s) => s.stressedShelterIds)
  const toggleStressedShelter = useWorkspace((s) => s.toggleStressedShelter)
  const messages = useWorkspace((s) => s.messages)
  const activeResultId = useWorkspace((s) => s.activeResultId)
  const rawWalkMin = useWorkspace((s) => s.walkMin ?? 15)
  const walkMin = VALID_WALK_MINS.has(rawWalkMin) ? rawWalkMin : 15

  const layers = useMemo(() => region.layers.filter((layer) => layer.available), [region.layers])
  const availableLayerIds = useMemo(() => new Set(layers.map((l) => l.layer_id)), [layers])
  const resultByShelterId = useMemo(() => new Map(resultRows.map((row) => [row.shelter_id, row])), [resultRows])
  const shelterById = useMemo(() => new Map(shelters.map((s) => [s.shelter_id, s])), [shelters])
  const proposedById = useMemo(() => new Map(proposedShelters.map((s) => [s.site_id, s])), [proposedShelters])
  const proposedCounts = useMemo(() => {
    let permanent = 0
    let temporary = 0
    for (const s of proposedShelters) {
      if (s.facility_type === 'permanent') permanent += 1
      else temporary += 1
    }
    return { permanent, temporary, total: proposedShelters.length }
  }, [proposedShelters])
  const expandedSet = useMemo(
    () => new Set(expandedShelterIds.map(normalizeOptionToShelterId)),
    [expandedShelterIds],
  )
  const stressedSet = useMemo(() => new Set(stressedShelterIds), [stressedShelterIds])

  // Authoritative multi-tier (Ⅰ档 / Ⅱ档) + delta map from raw expandedShelterIds or active recovery turn
  const { expandedTierMap, expandedDeltaMap } = useMemo(() => {
    const tierMap = new Map<string, 1 | 2>()
    const deltaMap = new Map<string, number>()
    if (!expandedSet.size) return { expandedTierMap: tierMap, expandedDeltaMap: deltaMap }

    for (const rawId of expandedShelterIds) {
      const sid = normalizeOptionToShelterId(rawId)
      const t = parseOptionTierNum(rawId)
      if (sid && t) tierMap.set(sid, t)
    }

    const recoveryTurn = [...messages]
      .reverse()
      .find((m) => m.role === 'assistant' && m.turn && (
        (activeResultId && m.turn.result_id === activeResultId)
        || m.turn.task_type === 'disaster_recovery'
        || Boolean(m.turn.composite?.comparison)
      ))?.turn

    const comp = recoveryTurn?.composite?.comparison as Record<string, unknown> | undefined
    const compRec = recoveryTurn?.composite?.comparison?.recovered
    const metrics = recoveryTurn?.metrics
    const optIds = [
      ...(Array.isArray(comp?.selected_option_ids) ? (comp.selected_option_ids as string[]) : []),
      ...(Array.isArray(compRec?.selected_option_ids) ? compRec.selected_option_ids : []),
      ...(Array.isArray(metrics?.selected_option_ids) ? (metrics.selected_option_ids as string[]) : []),
    ]
    for (const optId of optIds) {
      const sid = normalizeOptionToShelterId(optId)
      const t = parseOptionTierNum(optId)
      if (sid && expandedSet.has(sid) && t && !tierMap.has(sid)) tierMap.set(sid, t)
    }

    const selectedOpts = (Array.isArray(comp?.selected_options)
      ? comp.selected_options
      : Array.isArray(metrics?.selected_options)
        ? metrics.selected_options
        : []) as Array<{ option_id?: string; shelter_id?: string; delta_capacity_persons?: number }>
    for (const opt of selectedOpts) {
      const sid = opt.shelter_id
        ? normalizeOptionToShelterId(opt.shelter_id)
        : opt.option_id
          ? normalizeOptionToShelterId(opt.option_id)
          : ''
      if (!sid || !expandedSet.has(sid)) continue
      const t = opt.option_id ? parseOptionTierNum(opt.option_id) : null
      if (t) tierMap.set(sid, t)
      if (typeof opt.delta_capacity_persons === 'number' && opt.delta_capacity_persons > 0) {
        deltaMap.set(sid, Math.round(opt.delta_capacity_persons))
      }
    }
    return { expandedTierMap: tierMap, expandedDeltaMap: deltaMap }
  }, [activeResultId, expandedSet, expandedShelterIds, messages])

  const coverageLayerId = `coverage_${walkMin}min`
  const gapsLayerId = `access_gaps_${walkMin}min`

  // Keep active coverage / blind-spot layers synced whenever walkMin changes
  useEffect(() => {
    let changed = false
    const next: string[] = []
    for (const id of activeLayers) {
      if (id.startsWith('coverage_')) {
        const target = availableLayerIds.has(coverageLayerId) ? coverageLayerId : id
        if (target !== id) changed = true
        if (!next.includes(target)) next.push(target)
      } else if (id.startsWith('access_gaps_')) {
        const target = availableLayerIds.has(gapsLayerId) ? gapsLayerId : id
        if (target !== id) changed = true
        if (!next.includes(target)) next.push(target)
      } else if (!next.includes(id)) {
        next.push(id)
      }
    }
    if (changed) onActiveLayersChange(next)
  }, [activeLayers, availableLayerIds, coverageLayerId, gapsLayerId, onActiveLayersChange])

  // Close layer or filter popover on Escape
  useEffect(() => {
    if (!layerPanelOpen && !filterPanelOpen) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setLayerPanelOpen(false)
        setFilterPanelOpen(false)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [filterPanelOpen, layerPanelOpen])

  // Single-source-of-truth visibility for built shelters (combines master toggle, bucket/expanded toggles, scale tier, and per-venue hides)
  const builtMetaList = useMemo(() => {
    return shelters.map((s) => {
      const result = resultByShelterId.get(s.shelter_id)
      const isStressed = stressedSet.has(s.shelter_id)
      const isExpanded = expandedSet.has(s.shelter_id)
      const util = typeof result?.utilization === 'number' ? result.utilization : null
      const bucket: StatusBucket = isStressed
        ? 'damaged'
        : util !== null && util >= 0.995
          ? 'full'
          : util !== null && util >= 0.5
            ? 'amber'
            : util !== null
              ? 'ok'
              : 'unsolved'
      const solvedCap = typeof result?.capacity_persons === 'number' && result.capacity_persons > 0
        ? result.capacity_persons
        : null
      const capRaw = solvedCap ?? (Number.isFinite(s.capacity) ? s.capacity : 100)
      const loadPersons = typeof result?.load_persons === 'number' ? Math.max(0, Math.round(result.load_persons)) : null
      const scale = scaleTierFor(capRaw)
      return {
        shelter: s,
        sid: s.shelter_id,
        bucket,
        isStressed,
        isExpanded,
        capRaw,
        loadPersons,
        scale,
      }
    })
  }, [expandedSet, resultByShelterId, shelters, stressedSet])

  const visibleBuiltIds = useMemo(() => {
    const out = new Set<string>()
    if (!showBuiltMaster) return out
    for (const m of builtMetaList) {
      if (hiddenVenueIds.has(m.sid)) continue
      if (!visibleScales.has(m.scale)) continue
      if (m.bucket === 'damaged') {
        if (!visibleBucketSet.has('damaged')) continue
      } else if (m.isExpanded) {
        if (!showExpandedBucket) continue
      } else if (m.bucket === 'unsolved') {
        if (!visibleBucketSet.has('ok')) continue
      } else if (!visibleBucketSet.has(m.bucket)) {
        continue
      }
      out.add(m.sid)
    }
    return out
  }, [builtMetaList, hiddenVenueIds, showBuiltMaster, showExpandedBucket, visibleBucketSet, visibleScales])

  const visibleProposedIds = useMemo(() => {
    const out = new Set<string>()
    for (const s of proposedShelters) {
      if (!s.site_id) continue
      const isPerm = s.facility_type === 'permanent'
      if (isPerm && !showVirtualPerm) continue
      if (!isPerm && !showVirtualTemp) continue
      if (hiddenVenueIds.has(s.site_id)) continue
      const cap = Number.isFinite(s.capacity_persons) && s.capacity_persons > 0
        ? s.capacity_persons
        : (isPerm ? 5000 : 1800)
      if (!visibleScales.has(scaleTierFor(cap))) continue
      out.add(s.site_id)
    }
    return out
  }, [hiddenVenueIds, proposedShelters, showVirtualPerm, showVirtualTemp, visibleScales])

  const visibleProposedCount = visibleProposedIds.size

  const showPop3D = is3D && pop3dEnabled && availableLayerIds.has('population_heatmap')
  const showShelter3D = is3D && (activeLayers.includes('shelter_capacity') || activeLayers.includes('shelters'))
  const hasSelectedProposed = Boolean(selectedShelterId && !shelterById.has(selectedShelterId) && proposedById.has(selectedShelterId))

  const baseHeatOpacity = showPop3D ? Math.min(0.16, heatmapOpacity * 0.32) : heatmapOpacity
  const effectiveHeatOpacity = visibleProposedCount > 0 ? Math.min(0.25, baseHeatOpacity) : baseHeatOpacity
  const effectivePop3dOpacity = useMemo(() => {
    const basePopOpacity = Math.min(0.85, Math.max(0.24, heatmapOpacity * 1.6))
    return visibleProposedCount > 0 ? Math.min(0.34, basePopOpacity * 0.48) : basePopOpacity
  }, [heatmapOpacity, visibleProposedCount])

  const interactiveRef = useRef({
    resultByShelterId,
    selectedShelterId,
    hoveredShelterId,
    stressedSet,
    expandedSet,
    expandedTierMap,
    visibleBuiltIds,
    effectiveHeatOpacity,
    effectivePop3dOpacity,
    heatmapOpacity,
    is3D,
    agentOpen,
    layerPanelOpen,
    filterPanelOpen,
    catchmentEnabled,
    hasSelectedProposed,
  })
  interactiveRef.current = {
    resultByShelterId,
    selectedShelterId,
    hoveredShelterId,
    stressedSet,
    expandedSet,
    expandedTierMap,
    visibleBuiltIds,
    effectiveHeatOpacity,
    effectivePop3dOpacity,
    heatmapOpacity,
    is3D,
    agentOpen,
    layerPanelOpen,
    filterPanelOpen,
    catchmentEnabled,
    hasSelectedProposed,
  }

  const effectiveLayers = useMemo(() => {
    const out = [...activeLayers]
    if (basemapStyle === 'local_vector' && !out.includes('road_edges') && availableLayerIds.has('road_edges')) {
      out.push('road_edges')
    }
    if (showPop3D && !out.includes('population_3d')) {
      out.push('population_3d')
    }
    if (showShelter3D && !out.includes('shelter_3d')) {
      out.push('shelter_3d')
    }
    return out
  }, [activeLayers, availableLayerIds, basemapStyle, showPop3D, showShelter3D])

  // Reset cached region layers on region change
  useEffect(() => {
    window.cancelAnimationFrame(morphRafRef.current)
    window.cancelAnimationFrame(proposedRafRef.current)
    window.clearTimeout(deltaTimerRef.current)
    currentHeightsRef.current.clear()
    currentValuesRef.current.clear()
    prevTargetValuesRef.current.clear()
    prevStatusRef.current.clear()
    rippleMapRef.current.clear()
    deltaFlashRef.current.clear()
    morphingIdsRef.current.clear()
    lastMorphedRegionRef.current = null
    proposedHeightsRef.current.clear()
    proposedValuesRef.current.clear()
    proposedRipplesRef.current.clear()
    proposedMorphIdsRef.current.clear()
    lastProposedSigRef.current = ''
    setPillHoveredId(null)
    setCanvasHoveredId(null)
    setLayerData({})
    setLoadedRegionId(region.region_id)
    setLoadErrors({})
    setLoadingAssets([])
    setShowBuiltMaster(true)
    setHiddenBuckets(new Set())
    setShowExpandedBucket(true)
    setShowVirtualPerm(true)
    setShowVirtualTemp(true)
    setVisibleScales(new Set<ScaleTier>(['large', 'medium', 'small']))
    setHiddenVenueIds(new Set())
    setFilterQuery('')
    setFilterPanelOpen(false)
    fittedRegionRef.current = null
    if (container.current) delete container.current.dataset.didFit
  }, [region.region_id])

  // Initialize MapLibre once
  useEffect(() => {
    if (!container.current || mapRef.current) return
    const init3D = useWorkspace.getState().is3D ?? true
    const map = new maplibregl.Map({
      container: container.current,
      style: buildBasemapStyle(basemapStyle, tiandituToken),
      center: [113.382, 22.532],
      zoom: 12.85,
      pitch: init3D ? DEFAULT_3D_PITCH : 0,
      bearing: init3D ? DEFAULT_3D_BEARING : 0,
      maxPitch: 68,
      boxZoom: false,
      attributionControl: false,
    })
    map.addControl(new maplibregl.ScaleControl({ maxWidth: 96, unit: 'metric' }), 'bottom-right')
    mapRef.current = map

    let tileErrors = 0
    map.on('error', (event) => {
      const msg = String((event as { error?: { message?: string } })?.error?.message ?? '')
      if (/tile|arcgisonline|tianditu|autonavi|Failed to fetch|NetworkError/i.test(msg)) {
        tileErrors += 1
        if (tileErrors >= 6 && useWorkspace.getState().basemapStyle !== 'local_vector') {
          setTileFallbackNotice(true)
          setBasemapStyle('local_vector')
        }
      }
    })
    map.on('load', () => {
      setMapReady(true)
      setStyleRevision((r) => r + 1)
    })
    let lastHoverTs = 0
    map.on('mousemove', (event) => {
      const now = performance.now()
      if (now - lastHoverTs < 65) return
      lastHoverTs = now
      const bbox: [maplibregl.PointLike, maplibregl.PointLike] = [
        [event.point.x - 9, event.point.y - 9],
        [event.point.x + 9, event.point.y + 9],
      ]
      const features = map.queryRenderedFeatures(bbox)
      const proposedHit = features.find(
        (f) => f.layer.id.startsWith('sp-proposed-layer-') && !f.layer.id.includes('catchment') && Boolean(f.properties?.site_id),
      )
      const shelterHit = !proposedHit
        ? features.find((f) => f.layer.id.includes('shelter') && Boolean(f.properties?.shelter_id))
        : undefined
      const hitId = proposedHit?.properties?.site_id
        ? String(proposedHit.properties.site_id)
        : shelterHit?.properties?.shelter_id
          ? String(shelterHit.properties.shelter_id)
          : null
      map.getCanvas().style.cursor = hitId ? 'pointer' : ''
      setCanvasHoveredId((prev) => (prev === hitId ? prev : hitId))
    })
    const onCanvasLeave = () => setCanvasHoveredId(null)
    map.getCanvas().addEventListener('mouseleave', onCanvasLeave)

    const onMapFrame = () => syncCalloutPositionsRef.current()
    map.on('render', onMapFrame)
    map.on('move', onMapFrame)
    map.on('resize', onMapFrame)

    map.on('click', (event) => {
      const shiftPressed = Boolean(event.originalEvent?.shiftKey)
      const bbox: [maplibregl.PointLike, maplibregl.PointLike] = [
        [event.point.x - 9, event.point.y - 9],
        [event.point.x + 9, event.point.y + 9],
      ]
      const features = map.queryRenderedFeatures(bbox)
      const proposedHit = features.find(
        (item) => item.layer.id.startsWith('sp-proposed-layer-') && !item.layer.id.includes('catchment') && Boolean(item.properties?.site_id),
      )
      if (proposedHit?.properties?.site_id) {
        setSelectedShelterId(String(proposedHit.properties.site_id))
        return
      }
      const feature = features.find((item) => item.layer.id.includes('shelter') && Boolean(item.properties?.shelter_id))
      if (!feature?.properties?.shelter_id) {
        if (!shiftPressed) setSelectedShelterId(null)
        return
      }
      const sid = String(feature.properties.shelter_id)
      if (shiftPressed) {
        useWorkspace.getState().toggleStressedShelter(sid)
        return
      }
      setSelectedShelterId(sid)
    })
    return () => {
      window.cancelAnimationFrame(morphRafRef.current)
      window.cancelAnimationFrame(proposedRafRef.current)
      window.clearTimeout(deltaTimerRef.current)
      map.getCanvas().removeEventListener('mouseleave', onCanvasLeave)
      map.off('render', onMapFrame)
      map.off('move', onMapFrame)
      map.off('resize', onMapFrame)
      map.remove()
      mapRef.current = null
      setMapReady(false)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // Switch basemap style dynamically
  const lastStyleKeyRef = useRef(`${basemapStyle}:${tiandituToken}`)
  const styleReadyRef = useRef(false)
  useEffect(() => {
    if (mapReady) styleReadyRef.current = true
  }, [mapReady])

  useEffect(() => {
    const map = mapRef.current
    const key = `${basemapStyle}:${tiandituToken}`
    if (!map || !mapReady || key === lastStyleKeyRef.current) return
    lastStyleKeyRef.current = key
    styleReadyRef.current = false
    map.setStyle(buildBasemapStyle(basemapStyle, tiandituToken))
    map.once('style.load', () => {
      styleReadyRef.current = true
      setStyleRevision((r) => r + 1)
    })
  }, [basemapStyle, mapReady, tiandituToken])

  // Smooth pitch / bearing transition when toggling 3D <-> 2D
  const prevIs3DRef = useRef(is3D)
  useEffect(() => {
    const map = mapRef.current
    if (!map || !mapReady || prevIs3DRef.current === is3D) return
    prevIs3DRef.current = is3D
    map.easeTo({
      pitch: is3D ? DEFAULT_3D_PITCH : 0,
      bearing: is3D ? DEFAULT_3D_BEARING : 0,
      duration: 680,
      essential: true,
    })
  }, [is3D, mapReady])

  // Fetch missing active GeoJSON assets on demand
  useEffect(() => {
    let cancelled = false
    const currentLayerData = loadedRegionId === region.region_id ? layerData : {}
    const requiredAssets = [...new Set(effectiveLayers.map(dataAssetFor))].filter((assetId) => availableLayerIds.has(assetId))
    const missing = requiredAssets.filter((assetId) => !currentLayerData[assetId] && !loadErrors[assetId])
    if (!missing.length) return
    setLoadingAssets((current) => [...new Set([...current, ...missing])])
    Promise.all(missing.map(async (assetId) => {
      try {
        return [assetId, await api.geoJson(region.region_id, assetId)] as const
      } catch (error) {
        setLoadErrors((current) => ({ ...current, [assetId]: error instanceof Error ? error.message : '图层加载失败' }))
        return null
      }
    })).then((rows) => {
      if (cancelled) return
      setLayerData((current) => ({
        ...current,
        ...Object.fromEntries(rows.filter((row): row is readonly [string, FeatureCollection] => row !== null)),
      }))
      setLoadingAssets((current) => current.filter((id) => !missing.includes(id)))
    })
    return () => { cancelled = true }
  }, [availableLayerIds, effectiveLayers, layerData, loadedRegionId, loadErrors, region.region_id])

  // Memoize GCJ-02 projected GeoJSON layers when using Amap so WGS84 data aligns to 0m without mutating backend data
  const useGcj = basemapStyle === 'amap_light'
  const projectedLayerData = useMemo(() => {
    if (!useGcj) return layerData
    const out: Record<string, FeatureCollection> = {}
    for (const [key, fc] of Object.entries(layerData)) {
      out[key] = transformGeoJsonToGcj02(fc)
    }
    return out
  }, [layerData, useGcj])

  // Memoize client-side 3D population extrusion polygons (auto-aggregated for >16k grids)
  const population3DData = useMemo(() => {
    const src = loadedRegionId === region.region_id ? projectedLayerData.population_heatmap : undefined
    if (!src) return undefined
    return buildPopulationExtrusionGeoJson(src)
  }, [loadedRegionId, projectedLayerData.population_heatmap, region.region_id])

  const fitRegionOverview = useCallback((opts?: { pitch?: number; bearing?: number; duration?: number }) => {
    const map = mapRef.current
    if (!map) return
    const bounds = urbanOverviewBounds(projectedLayerData.shelter_capacity, projectedLayerData.boundary)
    if (!bounds) return
    const cur3D = useWorkspace.getState().is3D ?? true
    map.fitBounds(bounds, {
      padding: FIT_PADDING,
      maxZoom: 13.45,
      pitch: opts?.pitch ?? (cur3D ? DEFAULT_3D_PITCH : 0),
      bearing: opts?.bearing ?? (cur3D ? DEFAULT_3D_BEARING : 0),
      duration: opts?.duration ?? 780,
      essential: true,
    })
  }, [projectedLayerData.boundary, projectedLayerData.shelter_capacity])

  // Unified camera choreography subscription (handles flyTo, flyToOverview, and setMapCamera)
  const lastCamSeqRef = useRef<number>(0)
  const lastFlySeqRef = useRef<number>(0)
  useEffect(() => {
    const map = mapRef.current
    if (!map || !mapReady) return

    if (mapCamera && mapCamera.seq !== lastCamSeqRef.current) {
      lastCamSeqRef.current = mapCamera.seq
      if (flyToTarget) lastFlySeqRef.current = flyToTarget.seq
      const cur3D = useWorkspace.getState().is3D ?? true

      if (mapCamera.overview) {
        fitRegionOverview({
          pitch: mapCamera.pitch,
          bearing: mapCamera.bearing,
          duration: mapCamera.duration ?? 900,
        })
        return
      }
      if (mapCamera.bounds) {
        const [sw, ne] = mapCamera.bounds
        const pSw = useGcj ? wgs84ToGcj02(sw[0], sw[1]) : sw
        const pNe = useGcj ? wgs84ToGcj02(ne[0], ne[1]) : ne
        map.fitBounds([pSw, pNe], {
          padding: FIT_PADDING,
          maxZoom: mapCamera.zoom ?? 14.2,
          pitch: mapCamera.pitch ?? (cur3D ? DEFAULT_3D_PITCH : 0),
          bearing: mapCamera.bearing ?? (cur3D ? DEFAULT_3D_BEARING : 0),
          duration: mapCamera.duration ?? 950,
          essential: true,
        })
        return
      }
      if (mapCamera.center) {
        const [lon, lat] = mapCamera.center
        const [tx, ty] = useGcj ? wgs84ToGcj02(lon, lat) : [lon, lat]
        map.flyTo({
          center: [tx, ty],
          zoom: mapCamera.zoom ?? Math.max(map.getZoom(), 14.4),
          pitch: mapCamera.pitch ?? (cur3D ? 54 : 0),
          bearing: mapCamera.bearing ?? (cur3D ? -16 : 0),
          offset: [110, 0],
          duration: mapCamera.duration ?? 850,
          essential: true,
        })
        return
      }
      map.easeTo({
        ...(mapCamera.zoom !== undefined ? { zoom: mapCamera.zoom } : {}),
        ...(mapCamera.pitch !== undefined ? { pitch: mapCamera.pitch } : {}),
        ...(mapCamera.bearing !== undefined ? { bearing: mapCamera.bearing } : {}),
        duration: mapCamera.duration ?? 700,
        essential: true,
      })
      return
    }

    if (flyToTarget && flyToTarget.seq !== lastFlySeqRef.current) {
      lastFlySeqRef.current = flyToTarget.seq
      const cur3D = useWorkspace.getState().is3D ?? true
      if (flyToTarget.overview) {
        fitRegionOverview({
          pitch: flyToTarget.pitch,
          bearing: flyToTarget.bearing,
          duration: flyToTarget.duration ?? 850,
        })
        return
      }
      const [tx, ty] = useGcj ? wgs84ToGcj02(flyToTarget.lon, flyToTarget.lat) : [flyToTarget.lon, flyToTarget.lat]
      map.flyTo({
        center: [tx, ty],
        zoom: flyToTarget.zoom ?? Math.max(map.getZoom(), 14.4),
        pitch: flyToTarget.pitch ?? (cur3D ? 54 : 0),
        bearing: flyToTarget.bearing ?? (cur3D ? -16 : 0),
        offset: [110, 0],
        duration: flyToTarget.duration ?? 780,
        essential: true,
      })
    }
  }, [fitRegionOverview, flyToTarget, mapCamera, mapReady, useGcj])

  // Effect A: Mount/unmount GeoJSON layers ONLY when layer set, data, region, or basemap style changes (NO flicker!)
  const mountedRegionRef = useRef<string | null>(null)
  useEffect(() => {
    const map = mapRef.current
    if (!map || !mapReady || !styleReadyRef.current) return

    if (mountedRegionRef.current !== region.region_id) {
      for (const layer of map.getStyle().layers ?? []) {
        if (layer.id.startsWith('sp-layer-')) map.removeLayer(layer.id)
      }
      for (const id of Object.keys(map.getStyle().sources ?? {})) {
        if (id.startsWith('sp-source-')) map.removeSource(id)
      }
      mountedRegionRef.current = region.region_id
    }

    const activeSet = new Set(effectiveLayers)
    for (const layer of [...(map.getStyle().layers ?? [])]) {
      if (!layer.id.startsWith('sp-layer-')) continue
      const match = layer.id.match(/^sp-layer-sp-source-([a-z0-9_]+)-/)
      if (match && !activeSet.has(match[1])) {
        map.removeLayer(layer.id)
      }
    }
    for (const id of Object.keys(map.getStyle().sources ?? {})) {
      if (!id.startsWith('sp-source-')) continue
      const layerKey = id.replace(/^sp-source-/, '')
      if (!activeSet.has(layerKey)) {
        map.removeSource(id)
      }
    }

    const order = [...effectiveLayers].sort((a, b) => {
      const rank = (id: string) =>
        id === 'analysis_area' || id === 'network_buffer' ? 0
          : id === 'boundary' ? 1
            : id === 'road_edges' ? 2
              : id === 'population_heatmap' ? 3
                : id === 'population_grid' ? 4
                  : id.startsWith('coverage_') ? 5
                    : id.startsWith('access_gaps_') ? 6
                      : id === 'shelter_capacity' || id === 'shelters' ? 7
                        : id === 'population_3d' ? 8
                          : id === 'shelter_3d' ? 9
                            : 4
      return rank(a) - rank(b)
    })

    for (const id of order) {
      const assetId = dataAssetFor(id)
      const rawData = id === 'population_3d'
        ? population3DData
        : loadedRegionId === region.region_id
          ? projectedLayerData[assetId]
          : undefined
      if (!rawData) continue
      const sourceId = `sp-source-${id}`
      const isShelterPts = id === 'shelter_capacity' || id === 'shelters'
      if (!map.getSource(sourceId)) {
        const data = isShelterPts
          ? enrichShelterFeatures(
            rawData,
            interactiveRef.current.resultByShelterId,
            interactiveRef.current.selectedShelterId,
            interactiveRef.current.stressedSet,
            interactiveRef.current.expandedSet,
            interactiveRef.current.visibleBuiltIds,
          )
          : id === 'shelter_3d'
            ? buildShelterExtrusionGeoJson(
              rawData,
              interactiveRef.current.resultByShelterId,
              interactiveRef.current.selectedShelterId,
              interactiveRef.current.stressedSet,
              interactiveRef.current.expandedSet,
              interactiveRef.current.visibleBuiltIds,
              currentHeightsRef.current.size ? currentHeightsRef.current : undefined,
              rippleMapRef.current.size ? rippleMapRef.current : undefined,
              interactiveRef.current.hoveredShelterId,
              interactiveRef.current.expandedTierMap,
            )
            : rawData
        map.addSource(sourceId, { type: 'geojson', data })
        const descriptor = layers.find((item) => item.layer_id === assetId)
        paintFor(descriptor, id, sourceId, interactiveRef.current.is3D).forEach((layer) => {
          const spec = { ...layer, id: `sp-layer-${layer.id}` } as maplibregl.LayerSpecification
          if (id === 'population_heatmap' && spec.type === 'heatmap' && spec.paint) {
            spec.paint['heatmap-opacity'] = interactiveRef.current.effectiveHeatOpacity
          }
          if (id === 'population_3d' && spec.type === 'fill-extrusion' && spec.paint) {
            spec.paint['fill-extrusion-opacity'] = interactiveRef.current.effectivePop3dOpacity
          }
          map.addLayer(spec)
        })
      }
    }

    // Keep layer z-order crisp: ground shelter rings -> 3D population columns -> 3D shelter cylinders
    for (const shelterKey of ['shelter_capacity', 'shelters']) {
      for (const suffix of SHELTER_RING_SUFFIXES) {
        const lid = `sp-layer-sp-source-${shelterKey}-${suffix}`
        if (map.getLayer(lid)) map.moveLayer(lid)
      }
    }
    if (map.getLayer('sp-layer-sp-source-population_3d-extrusion')) {
      map.moveLayer('sp-layer-sp-source-population_3d-extrusion')
    }
    if (map.getLayer('sp-layer-sp-source-shelter_3d-extrusion')) {
      map.moveLayer('sp-layer-sp-source-shelter_3d-extrusion')
    }
    orderProposedLayers(map)

    const readyForRegionFit = loadedRegionId === region.region_id && (
      Boolean(projectedLayerData.shelter_capacity) || !availableLayerIds.has('shelter_capacity')
    )
    const overviewBounds = readyForRegionFit
      ? urbanOverviewBounds(projectedLayerData.shelter_capacity, projectedLayerData.boundary)
      : null

    if (overviewBounds && fittedRegionRef.current !== region.region_id) {
      const cur3D = interactiveRef.current.is3D
      map.fitBounds(overviewBounds, {
        padding: FIT_PADDING,
        maxZoom: 13.45,
        pitch: cur3D ? DEFAULT_3D_PITCH : 0,
        bearing: cur3D ? DEFAULT_3D_BEARING : 0,
        duration: 600,
      })
      fittedRegionRef.current = region.region_id
      map.getContainer().dataset.didFit = 'yes'
    }
  }, [availableLayerIds, effectiveLayers, layers, loadedRegionId, mapReady, population3DData, projectedLayerData, region.region_id, styleRevision])

  // Sync 2D shelter circle visibility when toggling 3D <-> 2D
  useEffect(() => {
    const map = mapRef.current
    const lid = 'sp-layer-sp-source-shelter_capacity-circle'
    if (!map || !mapReady || !styleReadyRef.current || !map.getLayer(lid)) return
    map.setPaintProperty(lid, 'circle-opacity', is3D ? 0 : 0.95)
    map.setPaintProperty(lid, 'circle-stroke-width', is3D ? 0 : 2.2)
  }, [is3D, mapReady, styleRevision])

  // Build visible shelter callout metadata (aligned 1:1 with GCJ-02 shelter coordinates & buckets)
  const sheltersLayerVisible = activeLayers.includes('shelter_capacity') || activeLayers.includes('shelters')
  const calloutItems = useMemo<CalloutItem[]>(() => {
    if (!sheltersLayerVisible || loadedRegionId !== region.region_id) return []
    const raw = projectedLayerData.shelter_capacity
    if (!raw) return []
    const items: CalloutItem[] = []
    for (const feature of raw.features) {
      if (!feature.geometry || feature.geometry.type !== 'Point') continue
      const sid = String(feature.properties?.shelter_id ?? '')
      if (!sid) continue
      const result = resultByShelterId.get(sid)
      const isStressed = stressedSet.has(sid)
      const isExpanded = expandedSet.has(sid)
      const util = typeof result?.utilization === 'number' ? result.utilization : null
      const bucket: StatusBucket = isStressed
        ? 'damaged'
        : util !== null && util >= 0.995
          ? 'full'
          : util !== null && util >= 0.5
            ? 'amber'
            : util !== null
              ? 'ok'
              : 'unsolved'
      const isVisible = visibleBuiltIds.has(sid)
      if (!isVisible) continue

      const origCap = Number(feature.properties?.capacity_persons_effective ?? feature.properties?.capacity_persons ?? 100)
      const solvedCap = typeof result?.capacity_persons === 'number' && result.capacity_persons > 0
        ? result.capacity_persons
        : null
      const capRaw = solvedCap ?? origCap
      const loadPersons = typeof result?.load_persons === 'number' ? Math.max(0, Math.round(result.load_persons)) : null
      const [lon, lat] = feature.geometry.coordinates as [number, number]
      const shelterRec = shelterById.get(sid)
      const fullName = shelterRec?.name
        || String(feature.properties?.shelter_name_demo ?? feature.properties?.confirmed_shelter_name ?? feature.properties?.shelter_name ?? sid)
      const expansionTier = isExpanded && !isStressed ? (expandedTierMap.get(sid) ?? null) : null
      const targetH = targetShelterHeight(capRaw, util, isStressed, isExpanded, expansionTier)
      const targetVal = isStressed ? 0 : (loadPersons ?? Math.round(capRaw))
      const effectiveAfterCap = Math.max(solvedCap ?? 0, loadPersons ?? 0)
      const authDelta = isExpanded && !isStressed ? (expandedDeltaMap.get(sid) ?? 0) : 0
      const expansionGain = isExpanded && !isStressed
        ? Math.max(authDelta, effectiveAfterCap > origCap ? Math.round(effectiveAfterCap - origCap) : 0)
        : 0
      items.push({
        sid,
        lon,
        lat,
        name: fullName,
        shortName: compactShelterName(fullName),
        bucket,
        isStressed,
        isExpanded,
        expansionTier,
        hasResult: Boolean(result),
        origCap,
        solvedCap,
        capRaw,
        loadPersons,
        targetH,
        targetVal,
        expansionGain,
        radius2d: baseShelterRadius(capRaw) + (isStressed || isExpanded ? 1.2 : 0),
      })
    }
    return items
  }, [
    expandedDeltaMap,
    expandedSet,
    expandedTierMap,
    loadedRegionId,
    projectedLayerData.shelter_capacity,
    region.region_id,
    resultByShelterId,
    shelterById,
    sheltersLayerVisible,
    stressedSet,
    visibleBuiltIds,
  ])

  const calloutItemsRef = useRef(calloutItems)
  calloutItemsRef.current = calloutItems

  // Build GCJ-02 projected virtual planned shelter items (unfiltered full batch for smooth 1,050ms rise animation)
  const allProposedItems = useMemo<ProposedCalloutItem[]>(() => {
    if (!proposedShelters.length) return []
    return proposedShelters
      .filter((s) => Number.isFinite(s.lon) && Number.isFinite(s.lat) && Boolean(s.site_id))
      .map((s) => {
        const [lon, lat] = useGcj ? wgs84ToGcj02(s.lon, s.lat) : [s.lon, s.lat]
        const ftype: 'permanent' | 'temporary' = s.facility_type === 'permanent' ? 'permanent' : 'temporary'
        const served = Math.max(0, Math.round(Number(s.served_persons) || 0))
        const cap = Math.max(1, Math.round(Number(s.capacity_persons) || (ftype === 'permanent' ? 5000 : 1800)))
        const util = Number.isFinite(s.utilization) ? Math.max(0, Math.min(1.5, s.utilization)) : served / cap
        const radiusM = proposedColumnRadius(ftype, util)
        const targetH = proposedTargetHeight(ftype, util, served)
        return {
          siteId: s.site_id,
          lon,
          lat,
          name: s.name || (ftype === 'permanent' ? '拟建永久避难所' : '拟建临时避难所'),
          shortName: compactProposedName(s.name, s.nearest_community),
          facilityType: ftype,
          capacityPersons: cap,
          servedPersons: served,
          utilization: util,
          costUnits: Number.isFinite(s.cost_units) ? s.cost_units : (ftype === 'permanent' ? 5 : 2),
          coveredNodes: Math.max(0, Math.round(Number(s.covered_nodes) || 0)),
          catchmentRadiusM: Math.max(120, Math.round(Number(s.catchment_radius_m) || 680)),
          nearestCommunity: s.nearest_community ?? null,
          targetH,
          radiusM,
          radius2d: ftype === 'permanent' ? 9.8 : 7.6,
          overviewRank: 999,
        }
      })
  }, [proposedShelters, useGcj])

  // Filtered visible virtual sites with dynamically balanced top-7 overview ranking
  // (e.g. toggling temporary OFF immediately reveals all 6 permanent pills; toggling permanent OFF promotes top 7 temporary pills)
  const proposedCalloutItems = useMemo<ProposedCalloutItem[]>(() => {
    const visibleItems = allProposedItems.filter((it) => visibleProposedIds.has(it.siteId))
    if (!visibleItems.length) return []

    const byServed = [...visibleItems].sort((a, b) => b.servedPersons - a.servedPersons)
    const perms = byServed.filter((x) => x.facilityType === 'permanent')
    const temps = byServed.filter((x) => x.facilityType === 'temporary')

    const rankedIds: string[] = []
    const pushUnique = (id: string) => {
      if (!rankedIds.includes(id)) rankedIds.push(id)
    }

    if (perms.length > 0 && temps.length > 0) {
      for (const it of byServed.slice(0, 4)) pushUnique(it.siteId)
      for (const it of perms.slice(0, 2)) pushUnique(it.siteId)
      for (const it of temps.slice(0, 2)) pushUnique(it.siteId)
      for (const it of byServed) pushUnique(it.siteId)
    } else {
      for (const it of byServed) pushUnique(it.siteId)
    }

    const rankById = new Map(rankedIds.map((id, idx) => [id, idx]))
    return visibleItems.map((it) => ({
      ...it,
      overviewRank: rankById.get(it.siteId) ?? 999,
    }))
  }, [allProposedItems, visibleProposedIds])

  const proposedCalloutItemsRef = useRef(proposedCalloutItems)
  proposedCalloutItemsRef.current = proposedCalloutItems

  const rawProposedSig = useMemo(
    () => allProposedItems
      .map((s) => `${s.siteId}:${s.facilityType}:${s.servedPersons}:${s.catchmentRadiusM}`)
      .join('|'),
    [allProposedItems],
  )

  // Reset per-ID hides cleanly when a brand-new proposedShelters batch arrives (and re-enable built shelters when leaving greenfield)
  useEffect(() => {
    if (prevProposedResetSigRef.current === rawProposedSig) return
    const hadPrev = prevProposedResetSigRef.current.length > 0
    prevProposedResetSigRef.current = rawProposedSig
    if (rawProposedSig.length > 0) {
      setShowVirtualPerm(true)
      setShowVirtualTemp(true)
      setHiddenVenueIds(new Set())
    } else if (hadPrev) {
      setShowBuiltMaster(true)
    }
  }, [rawProposedSig])

  // Guardrail 1 & 2: External flyToTarget auto-unhides filtered-out shelter/site BEFORE auto-clear runs;
  // otherwise auto-clear selectedShelterId if user filters it out so no orphan detail card floats.
  const ensureVenueVisible = useCallback((targetId: string) => {
    setHiddenVenueIds((prev) => {
      if (!prev.has(targetId)) return prev
      const next = new Set(prev)
      next.delete(targetId)
      return next
    })
    const vSite = proposedById.get(targetId)
    if (vSite) {
      if (vSite.facility_type === 'permanent') setShowVirtualPerm(true)
      else setShowVirtualTemp(true)
      const cap = Number.isFinite(vSite.capacity_persons) && vSite.capacity_persons > 0
        ? vSite.capacity_persons
        : (vSite.facility_type === 'permanent' ? 5000 : 1800)
      const sc = scaleTierFor(cap)
      setVisibleScales((prev) => (prev.has(sc) ? prev : new Set([...prev, sc])))
      return
    }
    const bMeta = builtMetaList.find((m) => m.sid === targetId)
    if (bMeta) {
      setShowBuiltMaster(true)
      setVisibleScales((prev) => (prev.has(bMeta.scale) ? prev : new Set([...prev, bMeta.scale])))
      if (bMeta.bucket === 'damaged') {
        setHiddenBuckets((prev) => {
          if (!prev.has('damaged')) return prev
          const next = new Set(prev); next.delete('damaged'); return next
        })
      } else if (bMeta.isExpanded) {
        setShowExpandedBucket(true)
      } else {
        const bKey = bMeta.bucket === 'unsolved' ? 'ok' : bMeta.bucket
        setHiddenBuckets((prev) => {
          if (!prev.has(bKey)) return prev
          const next = new Set(prev); next.delete(bKey); return next
        })
      }
    }
  }, [builtMetaList, proposedById])

  useEffect(() => {
    if (flyToTarget?.shelterId && flyToTarget.seq !== lastUnhideFlySeqRef.current) {
      lastUnhideFlySeqRef.current = flyToTarget.seq
      ensureVenueVisible(flyToTarget.shelterId)
      return
    }
    if (!selectedShelterId || loadedRegionId !== region.region_id) return
    if (shelters.length === 0 && proposedShelters.length === 0) return
    if (!visibleBuiltIds.has(selectedShelterId) && !visibleProposedIds.has(selectedShelterId)) {
      setSelectedShelterId(null)
    }
  }, [
    ensureVenueVisible,
    flyToTarget,
    loadedRegionId,
    proposedShelters.length,
    region.region_id,
    selectedShelterId,
    setSelectedShelterId,
    shelters.length,
    visibleBuiltIds,
    visibleProposedIds,
  ])

  // Direct DOM-ref 2D/3D projection + viewport-first priority de-collision with live DOM chrome bounds (<0.35ms/frame)
  const syncCalloutPositions = useCallback(() => {
    const map = mapRef.current
    const items = calloutItemsRef.current
    const vItems = proposedCalloutItemsRef.current
    if (!map || (!items.length && !vItems.length)) return
    const canvas = map.getCanvas()
    const canvasRect = canvas.getBoundingClientRect()
    const viewW = canvas.clientWidth || canvasRect.width || window.innerWidth
    const viewH = canvas.clientHeight || canvasRect.height || window.innerHeight
    const pitchDeg = map.getPitch()
    const is3DView = pitchDeg > 1
    const sinPitch = Math.sin((pitchDeg * Math.PI) / 180)
    const bearingRad = (map.getBearing() * Math.PI) / 180
    const cosB = Math.cos(bearingRad)
    const sinB = Math.sin(bearingRad)
    const zoom = map.getZoom()
    const isZoomed = zoom >= 14.2
    const isMidOrZoomed = zoom >= 13.8
    const now = performance.now()
    const cur = interactiveRef.current
    const selId = cur.selectedShelterId
    const hovId = cur.hoveredShelterId

    if (calloutLayerRef.current) {
      calloutLayerRef.current.classList.toggle('is-zoomed', isZoomed)
      const zStr = zoom.toFixed(2)
      if (calloutLayerRef.current.dataset.zoom !== zStr) calloutLayerRef.current.dataset.zoom = zStr
    }
    const setCoState = (el: HTMLButtonElement, state: 'visible' | 'offscreen' | 'occluded' | 'capped' | 'dropped') => {
      if (el.dataset.coState !== state) el.dataset.coState = state
    }

    // Measure live floating UI chrome via getBoundingClientRect() relative to the map canvas (zero phantom dead zones)
    const rawChromeRects: Array<[number, number, number, number]> = []
    const blockedRects: Array<[number, number, number, number]> = []
    const chromePad = 6
    const chromeNodes = document.querySelectorAll(CHROME_OVERLAY_SELECTOR)
    for (let i = 0; i < chromeNodes.length; i++) {
      const el = chromeNodes[i]
      const r = el.getBoundingClientRect()
      if (r.width < 4 || r.height < 4) continue
      const rl = r.left - canvasRect.left
      const rt = r.top - canvasRect.top
      const rr = r.right - canvasRect.left
      const rb = r.bottom - canvasRect.top
      if (rr <= 0 || rl >= viewW || rb <= 0 || rt >= viewH) continue
      rawChromeRects.push([rl, rt, rr, rb])
      blockedRects.push([
        Math.max(0, rl - chromePad),
        Math.max(0, rt - chromePad),
        Math.min(viewW, rr + chromePad),
        Math.min(viewH, rb + chromePad),
      ])
    }

    // Cap placed virtual pills ONLY after viewport filtering; remove cap completely at zoom >= 14.2
    const maxVirtualInView = isZoomed ? Infinity : zoom >= 13.7 ? 16 : 8

    type UnifiedEntry =
      | { kind: 'built'; item: CalloutItem; score: number }
      | { kind: 'virtual'; item: ProposedCalloutItem; score: number }

    const unified: UnifiedEntry[] = []
    for (const it of items) {
      unified.push({
        kind: 'built',
        item: it,
        score:
          (it.sid === hovId ? 100000 : 0)
          + (it.sid === selId ? 50000 : 0)
          + (it.isStressed ? 30000 : 0)
          + (it.isExpanded ? 25000 : 0)
          + Math.min(10000, it.capRaw),
      })
    }
    for (const vit of vItems) {
      const isHov = vit.siteId === hovId
      const isSel = vit.siteId === selId
      unified.push({
        kind: 'virtual',
        item: vit,
        score:
          (isHov ? 100000 : 0)
          + (isSel ? 50000 : 0)
          + 22000
          - vit.overviewRank * 60
          + Math.min(500, vit.servedPersons / 10),
      })
    }
    unified.sort((a, b) => b.score - a.score)

    const placed: Array<[number, number, number, number]> = []
    const hitsAny = (rects: Array<[number, number, number, number]>, l: number, t: number, r: number, b: number) => {
      for (let i = 0; i < rects.length; i++) {
        const p = rects[i]
        if (l < p[2] && r > p[0] && t < p[3] && b > p[1]) return true
      }
      return false
    }
    const findCoveringChrome = (x: number, y: number): [number, number, number, number] | null => {
      for (let i = 0; i < rawChromeRects.length; i++) {
        const p = rawChromeRects[i]
        if (x >= p[0] && x <= p[2] && y >= p[1] && y <= p[3]) return p
      }
      return null
    }
    const fitsInFrame = (l: number, t: number, r: number, b: number) =>
      l >= 10 && r <= viewW - 10 && t >= 10 && b <= viewH - 10

    const mapInternal = map as unknown as {
      _camera?: {
        projectedCamera?: { mercatorMatrix?: ArrayLike<number>; mercator?: { mercatorMatrix?: ArrayLike<number> } }
      }
      transform?: {
        mercatorMatrix?: ArrayLike<number>
        projectedCamera?: { mercatorMatrix?: ArrayLike<number>; mercator?: { mercatorMatrix?: ArrayLike<number> } }
      }
    }
    const mercMat = is3DView
      ? (mapInternal._camera?.projectedCamera?.mercatorMatrix
        ?? mapInternal._camera?.projectedCamera?.mercator?.mercatorMatrix
        ?? mapInternal.transform?.projectedCamera?.mercatorMatrix
        ?? mapInternal.transform?.projectedCamera?.mercator?.mercatorMatrix
        ?? mapInternal.transform?.mercatorMatrix)
      : undefined

    const resolveAnchor = (
      lon: number,
      lat: number,
      liveH: number,
      crownRimLift: number,
    ): { tipX: number; upTipY: number; downTipY: number; occluded: boolean } | null => {
      const pt = map.project([lon, lat])

      if (!is3DView) {
        const tipX = pt.x
        if (tipX < 16 || tipX > viewW - 16 || pt.y < 14 || pt.y > viewH - 14) return null
        const occluded = Boolean(findCoveringChrome(tipX, pt.y))
        const upTipY = Math.max(14, Math.min(viewH - 14, pt.y - crownRimLift))
        const downTipY = Math.max(14, Math.min(viewH - 14, pt.y + crownRimLift))
        return { tipX, upTipY, downTipY, occluded }
      }

      // Project exact 3D tower crown via MapLibre's GPU mercatorMatrix (exact perspective foreshortening + radial lean)
      let rawTipX = pt.x
      let rawTipY = pt.y
      let usedExact3D = false
      if (mercMat && mercMat.length >= 16) {
        const mc = maplibregl.MercatorCoordinate.fromLngLat([lon, lat], liveH)
        const cx = mercMat[0] * mc.x + mercMat[4] * mc.y + mercMat[8] * mc.z + mercMat[12]
        const cy = mercMat[1] * mc.x + mercMat[5] * mc.y + mercMat[9] * mc.z + mercMat[13]
        const cw = mercMat[3] * mc.x + mercMat[7] * mc.y + mercMat[11] * mc.z + mercMat[15]
        if (cw > 0.001) {
          const sx = ((cx / cw) + 1) * 0.5 * viewW
          const sy = (1 - (cy / cw)) * 0.5 * viewH - crownRimLift
          if (Number.isFinite(sx) && Number.isFinite(sy) && sy < pt.y - 2) {
            rawTipX = sx
            rawTipY = sy
            usedExact3D = true
          }
        }
      }
      if (!usedExact3D) {
        const cosLat = Math.max(0.25, Math.cos((lat * Math.PI) / 180))
        const dxLon = (100 * cosB) / (111320 * cosLat)
        const dxLat = (-100 * sinB) / 111320
        const ptSide = map.project([lon + dxLon, lat + dxLat])
        const pxPerMeter = Math.hypot(ptSide.x - pt.x, ptSide.y - pt.y) / 100
        rawTipY = pt.y - (liveH * pxPerMeter * sinPitch + crownRimLift)
      }

      // Keep column whenever its vertical shaft span [rawTipY, pt.y] visibly intersects the viewport
      if (pt.y < 64 || pt.y > viewH + 220 || rawTipY > viewH - 42) return null

      // Clamp 3D high-zoom overshoot onto the visible upper shaft so tall towers never vanish at zoom 15-18
      // (122px lets upward 26px pills with 18px stem sit at y=75..104, clearing the 64px topbar + 6px pad!)
      const maxAnchorY = Math.min(viewH - 28, pt.y - 12)
      const minAnchorY = Math.min(maxAnchorY, pt.y >= 140 ? 122 : 74)
      let anchorY = Math.max(minAnchorY, Math.min(maxAnchorY, rawTipY))

      const shaftXAt = (y: number) => {
        const dy = rawTipY - pt.y
        if (Math.abs(dy) < 1) return rawTipX
        const t = Math.max(0, Math.min(1, (y - pt.y) / dy))
        return pt.x + t * (rawTipX - pt.x)
      }

      let tipX = shaftXAt(anchorY)
      if (tipX < 16 || tipX > viewW - 16) return null

      // If upper crown sits behind topbar or KPI strip while lower shaft is visible, slide anchor down along the leaning shaft
      let guard = 0
      while (guard < 4) {
        const hit = findCoveringChrome(tipX, anchorY)
        if (!hit) break
        const nextY = hit[3] + 8
        if (nextY > maxAnchorY) break
        anchorY = nextY
        tipX = shaftXAt(anchorY)
        guard += 1
      }
      if (tipX < 16 || tipX > viewW - 16) return null
      const occluded = Boolean(findCoveringChrome(tipX, anchorY))
      return { tipX, upTipY: anchorY, downTipY: anchorY, occluded }
    }

    const tryGrid = (
      tipX: number,
      anchorY: number,
      stems: number[],
      dxs: number[],
      pillW: number,
      pillH: number,
      padX: number,
      padY: number,
      below: boolean,
      requireCleanStem: boolean,
    ): { stemH: number; pillDx: number; below: boolean; box: [number, number, number, number] } | null => {
      for (let si = 0; si < stems.length; si++) {
        const s = stems[si]
        if (requireCleanStem) {
          const stemHit = below
            ? hitsAny(placed, tipX - 3, anchorY + 2, tipX + 3, anchorY + s - 2)
            : hitsAny(placed, tipX - 3, anchorY - s + 2, tipX + 3, anchorY - 2)
          if (stemHit) continue
        }
        for (let di = 0; di < dxs.length; di++) {
          const dx = dxs[di]
          const cx = tipX + dx
          const l = cx - pillW / 2 - padX
          const r = cx + pillW / 2 + padX
          const t = below ? anchorY + s - padY : anchorY - s - pillH - padY
          const b = below ? anchorY + s + pillH + padY : anchorY - s + padY
          if (fitsInFrame(l, t, r, b) && !hitsAny(blockedRects, l, t, r, b) && !hitsAny(placed, l, t, r, b)) {
            return { stemH: s, pillDx: dx, below, box: [l, t, r, b] }
          }
        }
      }
      return null
    }

    const applyElbow = (root: HTMLButtonElement, stemEl: HTMLSpanElement | null, pillDx: number, activePillW: number) => {
      const half = activePillW / 2 - 10
      const overshoot = Math.abs(pillDx) - half
      if (overshoot > 2 && stemEl) {
        stemEl.style.setProperty('--elbow-w', `${Math.round(overshoot + 4)}px`)
        root.classList.toggle('is-elbow-right', pillDx > 0)
        root.classList.toggle('is-elbow-left', pillDx < 0)
      } else {
        if (stemEl) stemEl.style.setProperty('--elbow-w', '0px')
        root.classList.remove('is-elbow-right', 'is-elbow-left')
      }
    }

    const zoomedDxList = zoom >= 15.0
      ? [0, -38, 38, -68, 68, -96, 96, -124, 124]
      : [0, -38, 38, -68, 68, -96, 96]

    let placedVirtualCount = 0

    for (let i = 0; i < unified.length; i++) {
      const entry = unified[i]
      if (entry.kind === 'virtual') {
        const vItem = entry.item
        const dom = calloutRefs.current.get(vItem.siteId)
        if (!dom) continue
        const root = dom.root
        const isHovered = vItem.siteId === hovId
        const isSelected = vItem.siteId === selId

        const liveH = proposedHeightsRef.current.get(vItem.siteId) ?? vItem.targetH
        const crownRimLift = is3DView ? 12 : (vItem.radius2d + 8)
        const anchor = resolveAnchor(vItem.lon, vItem.lat, liveH, crownRimLift)
        if (!anchor || (anchor.occluded && !isHovered)) {
          root.style.visibility = 'hidden'
          if (dom.pillEl) dom.pillEl.style.pointerEvents = 'none'
          setCoState(root, !anchor ? 'offscreen' : 'occluded')
          continue
        }
        if (!isHovered && !isSelected && placedVirtualCount >= maxVirtualInView) {
          root.style.visibility = 'hidden'
          if (dom.pillEl) dom.pillEl.style.pointerEvents = 'none'
          setCoState(root, 'capped')
          continue
        }

        const { tipX, upTipY, downTipY } = anchor
        const liveVal = proposedValuesRef.current.get(vItem.siteId) ?? vItem.servedPersons
        const isRolling = proposedMorphIdsRef.current.has(vItem.siteId)
        const fullValText = formatFullVal(liveVal, false, isRolling)
        const compactValText = formatCompactVal(liveVal, false, isRolling)
        const fullW = estimateVirtualPillWidth(vItem.shortName, fullValText, false)
        const compactW = estimateVirtualPillWidth(vItem.shortName, compactValText, true, isZoomed) + 4
        const fullH = 26
        const compactH = isZoomed ? 20 : 19

        let mode: 'full' | 'compact' = 'full'
        let stemH = is3DView ? 18 : 12
        let pillDx = 0
        let isBelow = false
        let placedBox: [number, number, number, number] | null = null

        if (isHovered) {
          mode = 'full'
          stemH = lastStemBySidRef.current.get(vItem.siteId) ?? (is3DView ? 18 : 12)
          isBelow = lastBelowBySidRef.current.get(vItem.siteId) ?? (upTipY < 105)
          const rawDx = lastDxBySidRef.current.get(vItem.siteId) ?? 0
          const minDx = 14 + fullW / 2 - tipX
          const maxDx = viewW - 14 - fullW / 2 - tipX
          pillDx = Math.max(minDx, Math.min(maxDx, rawDx))
          const cx = tipX + pillDx
          const ay = isBelow ? downTipY : upTipY
          placedBox = isBelow
            ? [cx - fullW / 2 - 4, ay + stemH - 3, cx + fullW / 2 + 4, ay + stemH + fullH + 3]
            : [cx - fullW / 2 - 4, ay - stemH - fullH - 3, cx + fullW / 2 + 4, ay - stemH + 3]
        } else {
          const lowStems = is3DView ? [18, 44] : [12, 36]
          const highStems = is3DView ? [70, 96] : [60, 84]
          const allUpStems = [...lowStems, ...highStems]
          const belowStems = is3DView ? [14, 40, 66] : [10, 34, 58]
          const dxFull = isMidOrZoomed
            ? zoomedDxList
            : [0, -44, 44, -74, 74, -96, 96]

          const hit =
            tryGrid(tipX, upTipY, lowStems, dxFull, fullW, fullH, 4, 3, false, true)
            ?? tryGrid(tipX, upTipY, highStems, dxFull, fullW, fullH, 4, 3, false, true)
            ?? tryGrid(tipX, upTipY, allUpStems, dxFull, fullW, fullH, 4, 3, false, false)
            ?? tryGrid(tipX, downTipY, belowStems, dxFull, fullW, fullH, 4, 3, true, true)
            ?? tryGrid(tipX, downTipY, belowStems, dxFull, fullW, fullH, 4, 3, true, false)

          if (hit) {
            mode = 'full'
            stemH = hit.stemH
            pillDx = hit.pillDx
            isBelow = hit.below
            placedBox = hit.box
          } else {
            const cDx = isZoomed
              ? zoomedDxList
              : [...new Set([0, -Math.max(14, Math.floor(compactW / 2) - 4), Math.max(14, Math.floor(compactW / 2) - 4)])]
            const extUpStems = isZoomed ? [...allUpStems, 120] : allUpStems
            const extBelowStems = isZoomed ? [...belowStems, 92] : belowStems
            const cHit =
              tryGrid(tipX, upTipY, extUpStems, cDx, compactW, compactH, 3, 2, false, false)
              ?? tryGrid(tipX, downTipY, extBelowStems, cDx, compactW, compactH, 3, 2, true, false)
            if (cHit) {
              mode = 'compact'
              stemH = cHit.stemH
              pillDx = cHit.pillDx
              isBelow = cHit.below
              placedBox = cHit.box
            }
          }
          if (!placedBox) {
            root.style.visibility = 'hidden'
            if (dom.pillEl) dom.pillEl.style.pointerEvents = 'none'
            setCoState(root, 'dropped')
            continue
          }
        }

        if (placedBox) placed.push(placedBox)
        if (!isHovered && !isSelected) placedVirtualCount += 1
        if (!isHovered) {
          lastStemBySidRef.current.set(vItem.siteId, stemH)
          lastDxBySidRef.current.set(vItem.siteId, pillDx)
          lastBelowBySidRef.current.set(vItem.siteId, isBelow)
        }

        const finalTipY = isBelow ? downTipY : upTipY
        root.style.visibility = 'visible'
        setCoState(root, 'visible')
        if (dom.pillEl) dom.pillEl.style.pointerEvents = 'auto'
        root.style.transform = isBelow
          ? `translate3d(${tipX.toFixed(1)}px, ${finalTipY.toFixed(1)}px, 0) translate(-50%, 0%)`
          : `translate3d(${tipX.toFixed(1)}px, ${finalTipY.toFixed(1)}px, 0) translate(-50%, -100%)`
        root.style.zIndex = String(isHovered ? 66 : isSelected ? 54 : vItem.facilityType === 'permanent' ? 40 : 37)
        root.classList.toggle('is-compact', mode === 'compact')
        root.classList.remove('is-dot')
        root.classList.toggle('is-below', isBelow)
        root.classList.toggle('is-rolling', isRolling)
        root.classList.toggle('is-tall-stem', stemH > 52)
        if (dom.pillEl) dom.pillEl.style.setProperty('--pill-dx', `${pillDx}px`)
        if (dom.stemEl) dom.stemEl.style.height = `${stemH}px`
        applyElbow(root, dom.stemEl, pillDx, mode === 'compact' ? compactW : fullW)
        if (dom.valEl) {
          const nextValStr = mode === 'compact' ? compactValText : fullValText
          if (dom.valEl.textContent !== nextValStr) dom.valEl.textContent = nextValStr
        }
        continue
      }

      const item = entry.item
      const dom = calloutRefs.current.get(item.sid)
      if (!dom) continue
      const root = dom.root
      const isHovered = item.sid === hovId
      const isSelected = item.sid === selId
      const isHero = item.isStressed || item.isExpanded
      const isMajor = isHero || isSelected || isHovered || item.capRaw >= 1000
      const isFocal = isHero || isSelected || isHovered

      const liveH = currentHeightsRef.current.get(item.sid) ?? item.targetH
      const crownRimLift = is3DView ? (isHero ? 12 : 4) : (item.radius2d + 6)
      const anchor = resolveAnchor(item.lon, item.lat, liveH, crownRimLift)
      if (!anchor || (anchor.occluded && !isHovered)) {
        root.style.visibility = 'hidden'
        if (dom.pillEl) dom.pillEl.style.pointerEvents = 'none'
        setCoState(root, !anchor ? 'offscreen' : 'occluded')
        continue
      }

      const { tipX, upTipY, downTipY } = anchor
      const liveVal = currentValuesRef.current.get(item.sid) ?? item.targetVal
      const isRolling = morphingIdsRef.current.has(item.sid)
      const flash = deltaFlashRef.current.get(item.sid)
      const hasLiveFlash = Boolean(flash && flash.expiresAt > now)
      const deltaNum = hasLiveFlash
        ? flash!.delta
        : (item.expansionGain > 0 ? item.expansionGain : 0)
      const deltaText = formatDeltaBadge(deltaNum, item.expansionTier)

      const fullValText = formatFullVal(liveVal, item.isStressed, isRolling)
      const compactValText = formatCompactVal(liveVal, item.isStressed, isRolling)
      const fullW = estimatePillWidth(item.shortName, fullValText, deltaText, false) + (isMajor ? 4 : 0)
      const compactW = estimatePillWidth(item.shortName, compactValText, '', true, isZoomed) + 4
      const fullH = isMajor ? 26 : 22
      const compactH = isZoomed ? 20 : 19

      let mode: 'full' | 'compact' | 'dot' = 'full'
      let stemH = is3DView ? (isHero ? 20 : 11) : (isHero ? 12 : 7)
      let pillDx = 0
      let isBelow = false
      let placedBox: [number, number, number, number] | null = null

      if (isHovered) {
        // Keep hovered pill anchored strictly where the user's cursor entered (zero jump/flicker!)
        mode = 'full'
        stemH = lastStemBySidRef.current.get(item.sid) ?? (is3DView ? 12 : 8)
        isBelow = lastBelowBySidRef.current.get(item.sid) ?? (upTipY < 105)
        const rawDx = lastDxBySidRef.current.get(item.sid) ?? 0
        const minDx = 14 + fullW / 2 - tipX
        const maxDx = viewW - 14 - fullW / 2 - tipX
        pillDx = Math.max(minDx, Math.min(maxDx, rawDx))
        const cx = tipX + pillDx
        const ay = isBelow ? downTipY : upTipY
        placedBox = isBelow
          ? [cx - fullW / 2 - 4, ay + stemH - 3, cx + fullW / 2 + 4, ay + stemH + fullH + 3]
          : [cx - fullW / 2 - 4, ay - stemH - fullH - 3, cx + fullW / 2 + 4, ay - stemH + 3]
      } else if (isFocal) {
        const lowStems = is3DView ? [20, 46] : [12, 38]
        const highStems = is3DView ? [74, 100] : [64, 90]
        const allFocalStems = [...lowStems, ...highStems]
        const belowStems = is3DView ? [14, 40, 66] : [10, 34, 58]
        const dxCandidates = isMidOrZoomed
          ? zoomedDxList
          : [0, -44, 44, -72, 72, -96, 96]

        const hit =
          tryGrid(tipX, upTipY, lowStems, dxCandidates, fullW, fullH, 4, 3, false, true)
          ?? tryGrid(tipX, upTipY, highStems, dxCandidates, fullW, fullH, 4, 3, false, true)
          ?? tryGrid(tipX, upTipY, allFocalStems, dxCandidates, fullW, fullH, 4, 3, false, false)
          ?? tryGrid(tipX, downTipY, belowStems, dxCandidates, fullW, fullH, 4, 3, true, true)
          ?? tryGrid(tipX, downTipY, belowStems, dxCandidates, fullW, fullH, 4, 3, true, false)

        if (hit) {
          mode = 'full'
          stemH = hit.stemH
          pillDx = hit.pillDx
          isBelow = hit.below
          placedBox = hit.box
        } else {
          const cDx = isZoomed
            ? zoomedDxList
            : [...new Set([0, -Math.max(14, Math.floor(compactW / 2) - 4), Math.max(14, Math.floor(compactW / 2) - 4)])]
          const cHit =
            tryGrid(tipX, upTipY, isZoomed ? [...allFocalStems, 124] : allFocalStems, cDx, compactW, compactH, 3, 2, false, false)
            ?? tryGrid(tipX, downTipY, isZoomed ? [...belowStems, 92] : belowStems, cDx, compactW, compactH, 3, 2, true, false)
          if (cHit) {
            mode = 'compact'
            stemH = cHit.stemH
            pillDx = cHit.pillDx
            isBelow = cHit.below
            placedBox = cHit.box
          } else {
            const dHit =
              tryGrid(tipX, upTipY, [10, 28, 46, 64], [0], 14, 14, 1, 1, false, false)
              ?? tryGrid(tipX, downTipY, [10, 28, 46], [0], 14, 14, 1, 1, true, false)
            if (dHit) {
              mode = 'dot'
              stemH = dHit.stemH
              pillDx = 0
              isBelow = dHit.below
              placedBox = dHit.box
            }
          }
        }
        if (!placedBox) {
          root.style.visibility = 'hidden'
          if (dom.pillEl) dom.pillEl.style.pointerEvents = 'none'
          setCoState(root, 'dropped')
          continue
        }
      } else {
        // Routine built shelter: full horizontal side-nudge & 4 stem tiers (+ downward fallback) so adjacent pillars never drop labels
        const upStems = isMidOrZoomed
          ? (is3DView ? [11, 33, 56, 78] : [7, 29, 52, 74])
          : (zoom >= 12.6 || item.capRaw >= 600
            ? (is3DView ? [11, 33] : [7, 29])
            : (is3DView ? [11] : [7]))
        const belowStems = isMidOrZoomed
          ? (is3DView ? [12, 34, 58] : [9, 31, 54])
          : (is3DView ? [12] : [9])
        const dxFull = isMidOrZoomed ? zoomedDxList : [0, -32, 32]

        const hit =
          (isMidOrZoomed ? tryGrid(tipX, upTipY, upStems, dxFull, fullW, fullH, 4, 3, false, true) : null)
          ?? tryGrid(tipX, upTipY, upStems, dxFull, fullW, fullH, 4, 3, false, false)
          ?? tryGrid(tipX, downTipY, belowStems, dxFull, fullW, fullH, 4, 3, true, false)

        if (hit) {
          mode = 'full'
          stemH = hit.stemH
          pillDx = hit.pillDx
          isBelow = hit.below
          placedBox = hit.box
        } else {
          const compactUpStems = isMidOrZoomed
            ? (is3DView ? [10, 32, 54, 76, 98] : [6, 28, 50, 72, 94])
            : (is3DView ? [9, 27] : [6, 24])
          const compactBelowStems = isMidOrZoomed
            ? (is3DView ? [10, 32, 54, 76] : [8, 30, 52, 74])
            : (is3DView ? [10] : [8])
          const cDx = isZoomed ? zoomedDxList : [0, -24, 24]
          const cHit =
            tryGrid(tipX, upTipY, compactUpStems, cDx, compactW, compactH, 3, 2, false, false)
            ?? tryGrid(tipX, downTipY, compactBelowStems, cDx, compactW, compactH, 3, 2, true, false)
          if (cHit) {
            mode = 'compact'
            stemH = cHit.stemH
            pillDx = cHit.pillDx
            isBelow = cHit.below
            placedBox = cHit.box
          } else {
            const dotUpStems = is3DView ? [6, 20, 34, 48] : [4, 18, 32]
            const dHit =
              tryGrid(tipX, upTipY, dotUpStems, [0, -18, 18], 14, 14, 1, 1, false, false)
              ?? tryGrid(tipX, downTipY, [6, 20, 34], [0, -18, 18], 14, 14, 1, 1, true, false)
            if (dHit) {
              mode = 'dot'
              stemH = dHit.stemH
              pillDx = dHit.pillDx
              isBelow = dHit.below
              placedBox = dHit.box
            }
          }
        }
        if (!placedBox) {
          root.style.visibility = 'hidden'
          if (dom.pillEl) dom.pillEl.style.pointerEvents = 'none'
          setCoState(root, 'dropped')
          continue
        }
      }

      if (placedBox) placed.push(placedBox)
      if (!isHovered) {
        lastStemBySidRef.current.set(item.sid, stemH)
        lastDxBySidRef.current.set(item.sid, pillDx)
        lastBelowBySidRef.current.set(item.sid, isBelow)
      }

      const finalTipY = isBelow ? downTipY : upTipY
      root.style.visibility = 'visible'
      setCoState(root, 'visible')
      if (dom.pillEl) dom.pillEl.style.pointerEvents = 'auto'
      root.style.transform = isBelow
        ? `translate3d(${tipX.toFixed(1)}px, ${finalTipY.toFixed(1)}px, 0) translate(-50%, 0%)`
        : `translate3d(${tipX.toFixed(1)}px, ${finalTipY.toFixed(1)}px, 0) translate(-50%, -100%)`
      root.style.zIndex = String(
        isHovered ? 65
          : isSelected ? 52
            : item.isStressed ? 44
              : item.isExpanded ? 42
                : isRolling ? 38
                  : isMajor ? 30
                    : mode === 'full' ? 22
                      : mode === 'compact' ? 16
                        : 10,
      )
      root.classList.toggle('is-compact', mode === 'compact')
      root.classList.toggle('is-dot', mode === 'dot')
      root.classList.toggle('is-below', isBelow)
      root.classList.toggle('is-rolling', isRolling)
      root.classList.toggle('is-tall-stem', stemH > 52)
      if (dom.pillEl) {
        dom.pillEl.style.setProperty('--pill-dx', `${pillDx}px`)
      }
      if (dom.stemEl) dom.stemEl.style.height = `${stemH}px`
      applyElbow(root, dom.stemEl, pillDx, mode === 'compact' ? compactW : mode === 'dot' ? 14 : fullW)
      if (dom.valEl) {
        const nextValStr = mode === 'compact' ? compactValText : fullValText
        if (dom.valEl.textContent !== nextValStr) dom.valEl.textContent = nextValStr
      }
      if (dom.deltaEl) {
        const showDelta = mode === 'full' && Boolean(deltaText)
        if (dom.deltaEl.textContent !== (showDelta ? deltaText : '')) {
          dom.deltaEl.textContent = showDelta ? deltaText : ''
        }
        dom.deltaEl.classList.toggle('is-visible', showDelta)
        dom.deltaEl.classList.toggle('is-pos', deltaNum > 0)
        dom.deltaEl.classList.toggle('is-neg', deltaNum < 0)
        dom.deltaEl.classList.toggle('is-flash', hasLiveFlash)
      }
    }
  }, [])

  syncCalloutPositionsRef.current = syncCalloutPositions

  // Re-sync callouts whenever floating HUD panels resize (e.g. switching short vs tall PlanPanel tabs)
  useEffect(() => {
    if (!mapReady || typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(() => {
      syncCalloutPositionsRef.current()
    })
    const observed = document.querySelectorAll('.dx-panel, .dx-kpi-strip, .dx-topbar, .mp-legend-strip')
    observed.forEach((el) => ro.observe(el))
    return () => ro.disconnect()
  }, [mapReady])

  // Helper to push current live heights + selection/hover/ripples into MapLibre GeoJSON sources
  const flushShelterGeoJson = useCallback(() => {
    const map = mapRef.current
    if (!map || !mapReady || !styleReadyRef.current) return
    const raw = loadedRegionId === region.region_id ? projectedLayerData.shelter_capacity : undefined
    if (!raw) return
    const cur = interactiveRef.current
    const src2d = map.getSource('sp-source-shelter_capacity') as GeoJSONSource | undefined
    if (src2d) {
      src2d.setData(enrichShelterFeatures(raw, cur.resultByShelterId, cur.selectedShelterId, cur.stressedSet, cur.expandedSet, cur.visibleBuiltIds))
    }
    const src3d = map.getSource('sp-source-shelter_3d') as GeoJSONSource | undefined
    if (src3d) {
      src3d.setData(
        buildShelterExtrusionGeoJson(
          raw,
          cur.resultByShelterId,
          cur.selectedShelterId,
          cur.stressedSet,
          cur.expandedSet,
          cur.visibleBuiltIds,
          currentHeightsRef.current.size ? currentHeightsRef.current : undefined,
          rippleMapRef.current.size ? rippleMapRef.current : undefined,
          cur.hoveredShelterId,
          cur.expandedTierMap,
        ),
      )
    }
  }, [loadedRegionId, mapReady, projectedLayerData.shelter_capacity, region.region_id])

  // Effect B1: Smooth slow dynamic 3D height morph + rolling numbers (~1,050ms ease-out) on real data/state transitions
  useEffect(() => {
    if (!mapReady || loadedRegionId !== region.region_id) return
    const raw = projectedLayerData.shelter_capacity
    if (!raw) return
    if (!calloutItems.length) {
      window.cancelAnimationFrame(morphRafRef.current)
      rippleMapRef.current.clear()
      morphingIdsRef.current.clear()
      if (calloutLayerRef.current) calloutLayerRef.current.dataset.morphing = 'false'
      flushShelterGeoJson()
      syncCalloutPositions()
      return
    }

    window.cancelAnimationFrame(morphRafRef.current)
    window.clearTimeout(deltaTimerRef.current)

    const reducedMotion = typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
    const isInitialForRegion = lastMorphedRegionRef.current !== region.region_id

    if (isInitialForRegion || reducedMotion) {
      currentHeightsRef.current.clear()
      currentValuesRef.current.clear()
      prevTargetValuesRef.current.clear()
      prevStatusRef.current.clear()
      rippleMapRef.current.clear()
      deltaFlashRef.current.clear()
      morphingIdsRef.current.clear()
      for (const item of calloutItems) {
        currentHeightsRef.current.set(item.sid, item.targetH)
        currentValuesRef.current.set(item.sid, item.targetVal)
        prevTargetValuesRef.current.set(item.sid, item.targetVal)
        prevStatusRef.current.set(item.sid, { stressed: item.isStressed, expanded: item.isExpanded, bucket: item.bucket, hadResult: item.hasResult })
      }
      lastMorphedRegionRef.current = region.region_id
      if (calloutLayerRef.current) calloutLayerRef.current.dataset.morphing = 'false'
      flushShelterGeoJson()
      syncCalloutPositions()
      return
    }

    const startHeights = new Map<string, number>()
    const startValues = new Map<string, number>()
    const changedTone = new Map<string, 'damaged' | 'expanded' | 'restored'>()
    const now = performance.now()

    for (const item of calloutItems) {
      const prevH = currentHeightsRef.current.get(item.sid) ?? item.targetH
      const prevV = currentValuesRef.current.get(item.sid) ?? item.targetVal
      const prevTargetV = prevTargetValuesRef.current.get(item.sid) ?? prevV
      const prevSt = prevStatusRef.current.get(item.sid)
      startHeights.set(item.sid, prevH)
      startValues.set(item.sid, prevV)

      const heightChanged = Math.abs(item.targetH - prevH) >= 8
      const valChanged = Math.abs(item.targetVal - prevV) >= 1
      const targetValChanged = Math.abs(item.targetVal - prevTargetV) >= 1
      const statusChanged = Boolean(
        prevSt && (prevSt.stressed !== item.isStressed || prevSt.expanded !== item.isExpanded || prevSt.bucket !== item.bucket),
      )

      if (heightChanged || valChanged || statusChanged) {
        const tone: 'damaged' | 'expanded' | 'restored' = item.isStressed
          ? 'damaged'
          : item.isExpanded
            ? 'expanded'
            : 'restored'
        changedTone.set(item.sid, tone)
        // Compute delta only when comparing identical units (solved load <-> solved load, or cold cap <-> cold cap);
        // clear stale flashes when withdrawing/resetting from solved load back to cold raw capacity!
        const sameMetricUnit = Boolean(prevSt && prevSt.hadResult === item.hasResult)
        if (!item.hasResult && prevSt?.hadResult) {
          deltaFlashRef.current.delete(item.sid)
        } else if (targetValChanged && sameMetricUnit) {
          deltaFlashRef.current.set(item.sid, {
            delta: item.targetVal - prevTargetV,
            expiresAt: now + MORPH_DURATION_MS + DELTA_FLASH_HOLD_MS,
          })
        }
      }
      prevTargetValuesRef.current.set(item.sid, item.targetVal)
      prevStatusRef.current.set(item.sid, { stressed: item.isStressed, expanded: item.isExpanded, bucket: item.bucket, hadResult: item.hasResult })
    }

    if (changedTone.size === 0) {
      for (const item of calloutItems) {
        currentHeightsRef.current.set(item.sid, item.targetH)
        currentValuesRef.current.set(item.sid, item.targetVal)
      }
      flushShelterGeoJson()
      syncCalloutPositions()
      return
    }

    morphingIdsRef.current = new Set(changedTone.keys())
    if (calloutLayerRef.current) calloutLayerRef.current.dataset.morphing = 'true'
    const startTs = performance.now()
    let lastGeoPush = 0

    const step = (ts: number) => {
      const u = Math.min(1, (ts - startTs) / MORPH_DURATION_MS)
      // Smooth slow cubic-out glide (1,050ms)
      const ease = 1 - Math.pow(1 - u, 3.2)

      rippleMapRef.current.clear()
      for (const item of calloutItems) {
        const sH = startHeights.get(item.sid) ?? item.targetH
        const sV = startValues.get(item.sid) ?? item.targetVal
        currentHeightsRef.current.set(item.sid, sH + (item.targetH - sH) * ease)
        currentValuesRef.current.set(item.sid, Math.round(sV + (item.targetVal - sV) * ease))
        const tone = changedTone.get(item.sid)
        if (tone && u < 1) {
          rippleMapRef.current.set(item.sid, { progress: ease, tone })
        }
      }

      if (u >= 1 || ts - lastGeoPush >= 32) {
        lastGeoPush = ts
        flushShelterGeoJson()
      }
      syncCalloutPositions()

      if (u < 1) {
        morphRafRef.current = window.requestAnimationFrame(step)
      } else {
        rippleMapRef.current.clear()
        morphingIdsRef.current.clear()
        if (calloutLayerRef.current) calloutLayerRef.current.dataset.morphing = 'false'
        flushShelterGeoJson()
        syncCalloutPositions()
        deltaTimerRef.current = window.setTimeout(() => {
          const cutoff = performance.now()
          deltaFlashRef.current.forEach((entry, key) => {
            if (entry.expiresAt <= cutoff + 60) deltaFlashRef.current.delete(key)
          })
          syncCalloutPositions()
        }, DELTA_FLASH_HOLD_MS + 80)
      }
    }

    morphRafRef.current = window.requestAnimationFrame(step)
    return () => {
      window.cancelAnimationFrame(morphRafRef.current)
    }
  }, [calloutItems, flushShelterGeoJson, loadedRegionId, mapReady, projectedLayerData.shelter_capacity, region.region_id, syncCalloutPositions])

  // Effect B2: Instant zero-flicker update on selection / hover / filter / overlay panels / style / 3D toggle (never interrupts active morph!)
  useEffect(() => {
    flushShelterGeoJson()
    syncCalloutPositions()
  }, [agentOpen, filterPanelOpen, flushShelterGeoJson, hoveredShelterId, is3D, layerPanelOpen, selectedShelterId, styleRevision, syncCalloutPositions, visibleBuiltIds])

  // Helper to push live virtual blueprint GeoJSON (3D columns + ripples, or all 4 sources when full=true)
  const flushProposedGeoJson = useCallback((includeStatic = false) => {
    const map = mapRef.current
    if (!map || !mapReady || !styleReadyRef.current) return
    const vItems = proposedCalloutItemsRef.current
    const cur = interactiveRef.current

    if (includeStatic) {
      const catchSrc = map.getSource('sp-proposed-source-catchment') as GeoJSONSource | undefined
      if (catchSrc) catchSrc.setData(buildProposedCatchmentGeoJson(vItems, cur.selectedShelterId, cur.hoveredShelterId))
      const ringSrc = map.getSource('sp-proposed-source-rings') as GeoJSONSource | undefined
      if (ringSrc) ringSrc.setData(buildProposedRingsGeoJson(vItems, cur.selectedShelterId, cur.hoveredShelterId))
      const src2d = map.getSource('sp-proposed-source-2d') as GeoJSONSource | undefined
      if (src2d) src2d.setData(buildProposed2DGeoJson(vItems, cur.selectedShelterId, cur.hoveredShelterId))
    }

    const src3d = map.getSource('sp-proposed-source-3d') as GeoJSONSource | undefined
    if (src3d) {
      src3d.setData(
        buildProposed3DGeoJson(
          vItems,
          proposedHeightsRef.current.size ? proposedHeightsRef.current : undefined,
          proposedRipplesRef.current.size ? proposedRipplesRef.current : undefined,
          cur.hoveredShelterId,
          cur.selectedShelterId,
        ),
      )
    }
  }, [mapReady])

  // Effect P1: Mount / unmount virtual planned blueprint MapLibre sources & layers cleanly
  // Cool Blueprint Palette: Royal Violet-Indigo (#6D28D9 / #A78BFA) permanent + Electric Cyan (#0284C7 / #38BDF8) temporary
  useEffect(() => {
    const map = mapRef.current
    if (!map || !mapReady || !styleReadyRef.current) return

    if (!allProposedItems.length) {
      removeProposedMapLayers(map)
      return
    }

    const cur = interactiveRef.current
    const vItems = proposedCalloutItemsRef.current
    const vis3D = cur.is3D ? 'visible' : 'none'
    const vis2D = cur.is3D ? 'none' : 'visible'
    const visCatch = cur.catchmentEnabled ? 'visible' : 'none'

    if (!map.getSource('sp-proposed-source-catchment')) {
      map.addSource('sp-proposed-source-catchment', {
        type: 'geojson',
        data: buildProposedCatchmentGeoJson(vItems, cur.selectedShelterId, cur.hoveredShelterId),
      })
      map.addLayer({
        id: 'sp-proposed-layer-catchment-fill',
        type: 'fill',
        source: 'sp-proposed-source-catchment',
        layout: { visibility: visCatch },
        paint: {
          'fill-color': ['match', ['get', '__ftype'], 'permanent', '#6D28D9', '#0284C7'],
          'fill-opacity': ['case', ['==', ['get', '__is_focus'], true], 0.13, 0.055],
        },
      })
      map.addLayer({
        id: 'sp-proposed-layer-catchment-stroke',
        type: 'line',
        source: 'sp-proposed-source-catchment',
        layout: { visibility: visCatch },
        paint: {
          'line-color': ['match', ['get', '__ftype'], 'permanent', '#6D28D9', '#0284C7'],
          'line-width': ['case', ['==', ['get', '__is_focus'], true], 2.0, 1.15],
          'line-opacity': ['case', ['==', ['get', '__is_focus'], true], 0.82, 0.44],
          'line-dasharray': [4, 3],
        },
      })
    }

    if (!map.getSource('sp-proposed-source-rings')) {
      map.addSource('sp-proposed-source-rings', {
        type: 'geojson',
        data: buildProposedRingsGeoJson(vItems, cur.selectedShelterId, cur.hoveredShelterId),
      })
      map.addLayer({
        id: 'sp-proposed-layer-ring-outer',
        type: 'line',
        source: 'sp-proposed-source-rings',
        filter: ['==', ['get', '__kind'], 'ring-outer'],
        paint: {
          'line-color': ['match', ['get', '__ftype'], 'permanent', '#A78BFA', '#38BDF8'],
          'line-width': 1.75,
          'line-opacity': 0.92,
          'line-dasharray': [3, 2.5],
        },
      })
      map.addLayer({
        id: 'sp-proposed-layer-ring-inner',
        type: 'line',
        source: 'sp-proposed-source-rings',
        filter: ['==', ['get', '__kind'], 'ring-inner'],
        paint: {
          'line-color': ['match', ['get', '__ftype'], 'permanent', '#6D28D9', '#0284C7'],
          'line-width': 2.0,
          'line-opacity': 0.95,
        },
      })
      map.addLayer({
        id: 'sp-proposed-layer-ring-focus',
        type: 'line',
        source: 'sp-proposed-source-rings',
        filter: ['==', ['get', '__kind'], 'ring-focus'],
        paint: {
          'line-color': ['get', '__color'],
          'line-width': 2.4,
          'line-opacity': 0.95,
        },
      })
    }

    if (!map.getSource('sp-proposed-source-2d')) {
      map.addSource('sp-proposed-source-2d', {
        type: 'geojson',
        data: buildProposed2DGeoJson(vItems, cur.selectedShelterId, cur.hoveredShelterId),
      })
      map.addLayer({
        id: 'sp-proposed-layer-2d-halo',
        type: 'circle',
        source: 'sp-proposed-source-2d',
        layout: { visibility: vis2D },
        paint: {
          'circle-radius': ['get', '__halo_r'],
          'circle-color': ['match', ['get', '__ftype'], 'permanent', 'rgba(109, 40, 217, 0.13)', 'rgba(2, 132, 199, 0.13)'],
          'circle-stroke-color': ['match', ['get', '__ftype'], 'permanent', '#A78BFA', '#38BDF8'],
          'circle-stroke-width': ['case', ['==', ['get', '__is_focus'], true], 2.2, 1.4],
          'circle-stroke-opacity': 0.9,
        },
      })
      map.addLayer({
        id: 'sp-proposed-layer-2d-circle',
        type: 'circle',
        source: 'sp-proposed-source-2d',
        layout: { visibility: vis2D },
        paint: {
          'circle-radius': ['get', '__r'],
          'circle-color': ['match', ['get', '__ftype'], 'permanent', 'rgba(109, 40, 217, 0.36)', 'rgba(2, 132, 199, 0.36)'],
          'circle-stroke-color': ['match', ['get', '__ftype'], 'permanent', '#6D28D9', '#0284C7'],
          'circle-stroke-width': 2.3,
          'circle-opacity': 0.96,
        },
      })
      map.addLayer({
        id: 'sp-proposed-layer-2d-core',
        type: 'circle',
        source: 'sp-proposed-source-2d',
        layout: { visibility: vis2D },
        paint: {
          'circle-radius': 3.2,
          'circle-color': ['match', ['get', '__ftype'], 'permanent', '#A78BFA', '#38BDF8'],
          'circle-stroke-color': '#FFFFFF',
          'circle-stroke-width': 1.2,
        },
      })
    }

    if (!map.getSource('sp-proposed-source-3d')) {
      map.addSource('sp-proposed-source-3d', {
        type: 'geojson',
        data: buildProposed3DGeoJson(
          vItems,
          proposedHeightsRef.current.size ? proposedHeightsRef.current : undefined,
          proposedRipplesRef.current.size ? proposedRipplesRef.current : undefined,
          cur.hoveredShelterId,
          cur.selectedShelterId,
        ),
      })
      map.addLayer({
        id: 'sp-proposed-layer-3d-ripple',
        type: 'fill-extrusion',
        source: 'sp-proposed-source-3d',
        filter: ['==', ['get', '__part'], 'ripple'],
        layout: { visibility: vis3D },
        paint: {
          'fill-extrusion-height': ['get', '__h'],
          'fill-extrusion-base': ['get', '__base'],
          'fill-extrusion-color': ['get', '__color'],
          'fill-extrusion-opacity': 0.74,
          'fill-extrusion-vertical-gradient': false,
        },
      })
      map.addLayer({
        id: 'sp-proposed-layer-3d-plinth',
        type: 'fill-extrusion',
        source: 'sp-proposed-source-3d',
        filter: ['==', ['get', '__part'], 'plinth'],
        layout: { visibility: vis3D },
        paint: {
          'fill-extrusion-height': ['get', '__h'],
          'fill-extrusion-base': ['get', '__base'],
          'fill-extrusion-color': ['get', '__color'],
          'fill-extrusion-opacity': 0.92,
          'fill-extrusion-vertical-gradient': false,
        },
      })
      map.addLayer({
        id: 'sp-proposed-layer-3d-body',
        type: 'fill-extrusion',
        source: 'sp-proposed-source-3d',
        filter: ['==', ['get', '__part'], 'body'],
        layout: { visibility: vis3D },
        paint: {
          'fill-extrusion-height': ['get', '__h'],
          'fill-extrusion-base': ['get', '__base'],
          'fill-extrusion-color': ['get', '__color'],
          'fill-extrusion-opacity': 0.68,
          'fill-extrusion-vertical-gradient': true,
        },
      })
      map.addLayer({
        id: 'sp-proposed-layer-3d-cap',
        type: 'fill-extrusion',
        source: 'sp-proposed-source-3d',
        filter: ['==', ['get', '__part'], 'cap'],
        layout: { visibility: vis3D },
        paint: {
          'fill-extrusion-height': ['get', '__h'],
          'fill-extrusion-base': ['get', '__base'],
          'fill-extrusion-color': ['get', '__color'],
          'fill-extrusion-opacity': 0.96,
          'fill-extrusion-vertical-gradient': true,
        },
      })
    }

    orderProposedLayers(map)
    flushProposedGeoJson(true)
    syncCalloutPositions()
  }, [allProposedItems.length, flushProposedGeoJson, mapReady, styleRevision, syncCalloutPositions])

  // Effect P2: Smooth 1,050ms 0m -> targetH rising animation + violet/cyan blueprint radar ripples + rolling served_persons
  // Triggers ONLY on new backend greenfield batches (rawProposedSig); selective filtering updates instantaneously via Effect P3!
  useEffect(() => {
    window.cancelAnimationFrame(proposedRafRef.current)

    if (!allProposedItems.length) {
      proposedHeightsRef.current.clear()
      proposedValuesRef.current.clear()
      proposedRipplesRef.current.clear()
      proposedMorphIdsRef.current.clear()
      lastProposedSigRef.current = ''
      const curSel = useWorkspace.getState().selectedShelterId
      if (curSel && !shelterById.has(curSel)) {
        setSelectedShelterId(null)
      }
      syncCalloutPositions()
      return
    }

    if (!mapReady) return
    if (lastProposedSigRef.current === rawProposedSig) {
      flushProposedGeoJson(true)
      syncCalloutPositions()
      return
    }
    lastProposedSigRef.current = rawProposedSig

    const reducedMotion = typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
    if (reducedMotion) {
      proposedHeightsRef.current.clear()
      proposedValuesRef.current.clear()
      proposedRipplesRef.current.clear()
      proposedMorphIdsRef.current.clear()
      for (const item of allProposedItems) {
        proposedHeightsRef.current.set(item.siteId, item.targetH)
        proposedValuesRef.current.set(item.siteId, item.servedPersons)
      }
      flushProposedGeoJson(true)
      syncCalloutPositions()
      return
    }

    const startHeights = new Map<string, number>()
    const startValues = new Map<string, number>()
    const nextIds = new Set<string>()
    for (const item of allProposedItems) {
      nextIds.add(item.siteId)
      const prevH = proposedHeightsRef.current.get(item.siteId)
      const prevV = proposedValuesRef.current.get(item.siteId)
      startHeights.set(item.siteId, prevH !== undefined ? prevH : 0)
      startValues.set(item.siteId, prevV !== undefined ? prevV : 0)
      if (prevH === undefined) proposedHeightsRef.current.set(item.siteId, 0)
      if (prevV === undefined) proposedValuesRef.current.set(item.siteId, 0)
    }

    for (const oldId of [...proposedHeightsRef.current.keys()]) {
      if (!nextIds.has(oldId)) {
        proposedHeightsRef.current.delete(oldId)
        proposedValuesRef.current.delete(oldId)
        proposedRipplesRef.current.delete(oldId)
      }
    }

    proposedMorphIdsRef.current = nextIds
    if (calloutLayerRef.current) calloutLayerRef.current.dataset.proposedMorphing = 'true'
    const startTs = performance.now()
    let lastGeoPush = 0

    const step = (ts: number) => {
      const elapsed = ts - startTs
      const globalU = Math.min(1, elapsed / MORPH_DURATION_MS)
      proposedRipplesRef.current.clear()

      for (let idx = 0; idx < allProposedItems.length; idx++) {
        const item = allProposedItems[idx]
        const staggerMs = item.facilityType === 'permanent'
          ? Math.min(45, idx * 6)
          : Math.min(120, 40 + idx * 3)
        const localU = Math.min(1, Math.max(0, (elapsed - staggerMs) / Math.max(400, MORPH_DURATION_MS - staggerMs)))
        const ease = 1 - Math.pow(1 - localU, 3.2)
        const sH = startHeights.get(item.siteId) ?? 0
        const sV = startValues.get(item.siteId) ?? 0
        proposedHeightsRef.current.set(item.siteId, sH + (item.targetH - sH) * ease)
        proposedValuesRef.current.set(item.siteId, Math.round(sV + (item.servedPersons - sV) * ease))
        if (localU > 0.01 && localU < 0.99) {
          proposedRipplesRef.current.set(item.siteId, { progress: ease, ftype: item.facilityType })
        }
      }

      if (globalU >= 1 || ts - lastGeoPush >= 32) {
        lastGeoPush = ts
        flushProposedGeoJson(false)
      }
      syncCalloutPositions()

      if (globalU < 1) {
        proposedRafRef.current = window.requestAnimationFrame(step)
      } else {
        for (const item of allProposedItems) {
          proposedHeightsRef.current.set(item.siteId, item.targetH)
          proposedValuesRef.current.set(item.siteId, item.servedPersons)
        }
        proposedRipplesRef.current.clear()
        proposedMorphIdsRef.current.clear()
        if (calloutLayerRef.current) calloutLayerRef.current.dataset.proposedMorphing = 'false'
        flushProposedGeoJson(true)
        syncCalloutPositions()
      }
    }

    flushProposedGeoJson(true)
    proposedRafRef.current = window.requestAnimationFrame(step)
    return () => {
      window.cancelAnimationFrame(proposedRafRef.current)
    }
  }, [allProposedItems, flushProposedGeoJson, mapReady, rawProposedSig, setSelectedShelterId, shelterById, syncCalloutPositions])

  // Effect P3: Instant visibility + filter + selection/hover sync for virtual blueprint layers (3D <-> 2D & catchment toggle)
  useEffect(() => {
    const map = mapRef.current
    if (!map || !mapReady || !styleReadyRef.current || !allProposedItems.length) return
    const vis3D = is3D ? 'visible' : 'none'
    const vis2D = is3D ? 'none' : 'visible'
    const visCatch = catchmentEnabled ? 'visible' : 'none'

    for (const lid of ['sp-proposed-layer-catchment-fill', 'sp-proposed-layer-catchment-stroke']) {
      if (map.getLayer(lid)) map.setLayoutProperty(lid, 'visibility', visCatch)
    }
    for (const lid of ['sp-proposed-layer-2d-halo', 'sp-proposed-layer-2d-circle', 'sp-proposed-layer-2d-core']) {
      if (map.getLayer(lid)) map.setLayoutProperty(lid, 'visibility', vis2D)
    }
    for (const lid of [
      'sp-proposed-layer-3d-ripple',
      'sp-proposed-layer-3d-plinth',
      'sp-proposed-layer-3d-body',
      'sp-proposed-layer-3d-cap',
    ]) {
      if (map.getLayer(lid)) map.setLayoutProperty(lid, 'visibility', vis3D)
    }
    flushProposedGeoJson(true)
    syncCalloutPositions()
  }, [allProposedItems.length, catchmentEnabled, filterPanelOpen, flushProposedGeoJson, hoveredShelterId, is3D, mapReady, proposedCalloutItems, selectedShelterId, styleRevision, syncCalloutPositions])

  // Effect C: Live 60fps heatmap & 3D terrain opacity adjustment (soften terrain to 0.34 / heatmap 0.25 when visible virtual columns exist)
  useEffect(() => {
    const map = mapRef.current
    if (!map || !mapReady || !styleReadyRef.current) return
    const heatId = 'sp-layer-sp-source-population_heatmap-heat'
    if (map.getLayer(heatId)) {
      map.setPaintProperty(heatId, 'heatmap-opacity', effectiveHeatOpacity)
    }
    const pop3dId = 'sp-layer-sp-source-population_3d-extrusion'
    if (map.getLayer(pop3dId)) {
      map.setPaintProperty(pop3dId, 'fill-extrusion-opacity', effectivePop3dOpacity)
    }
  }, [effectiveHeatOpacity, effectivePop3dOpacity, mapReady, styleRevision])

  // Effect D: Subtle breathing halo for damaged (stressed) shelters only when present
  useEffect(() => {
    const map = mapRef.current
    const pulseLayerId = 'sp-layer-sp-source-shelter_capacity-pulse'
    if (!map || !mapReady || stressedShelterIds.length === 0) return
    if (typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return

    let rafId = 0
    let lastTick = 0
    const tick = (now: number) => {
      rafId = window.requestAnimationFrame(tick)
      if (now - lastTick < 50) return
      lastTick = now
      if (!styleReadyRef.current || !map.getLayer(pulseLayerId)) return
      const phase = (Math.sin(now / 520) + 1) * 0.5
      map.setPaintProperty(pulseLayerId, 'circle-stroke-width', 2 + phase * 5.5)
      map.setPaintProperty(pulseLayerId, 'circle-stroke-opacity', 0.48 - phase * 0.34)
      map.setPaintProperty(pulseLayerId, 'circle-opacity', 0.9 - phase * 0.42)
    }
    rafId = window.requestAnimationFrame(tick)
    return () => window.cancelAnimationFrame(rafId)
  }, [mapReady, stressedShelterIds.length, styleRevision])

  const toggleExactLayer = (id: string) => onActiveLayersChange(
    activeLayers.includes(id) ? activeLayers.filter((layer) => layer !== id) : [...activeLayers, id],
  )

  const togglePrefixLayer = (prefix: 'coverage_' | 'access_gaps_', targetId: string) => {
    const hasAny = activeLayers.some((id) => id.startsWith(prefix))
    if (hasAny) {
      onActiveLayersChange(activeLayers.filter((id) => !id.startsWith(prefix)))
    } else if (availableLayerIds.has(targetId)) {
      onActiveLayersChange([...activeLayers, targetId])
    }
  }

  const boundaryOn = activeLayers.includes('boundary') || activeLayers.includes('analysis_area') || activeLayers.includes('network_buffer')
  const toggleBoundaryGroup = () => {
    if (boundaryOn) {
      onActiveLayersChange(activeLayers.filter((id) => id !== 'boundary' && id !== 'analysis_area' && id !== 'network_buffer'))
    } else {
      const additions: string[] = []
      if (availableLayerIds.has('boundary')) additions.push('boundary')
      if (availableLayerIds.has('analysis_area')) additions.push('analysis_area')
      else if (!additions.length && availableLayerIds.has('network_buffer')) additions.push('network_buffer')
      if (additions.length) onActiveLayersChange([...activeLayers, ...additions])
    }
  }

  const handleTogglePop3D = () => {
    if (!is3D) {
      setIs3D(true)
      setPop3dEnabled(true)
      return
    }
    setPop3dEnabled((v) => !v)
  }

  const heatmapOn = activeLayers.includes('population_heatmap')
  const popGridOn = activeLayers.includes('population_grid')
  const coverageOn = activeLayers.some((id) => id.startsWith('coverage_'))
  const gapsOn = activeLayers.some((id) => id.startsWith('access_gaps_'))
  const roadsOn = effectiveLayers.includes('road_edges')

  const activeOverlayCount = [
    showPop3D,
    heatmapOn,
    popGridOn,
    coverageOn,
    gapsOn,
    roadsOn,
    boundaryOn,
    proposedCounts.total > 0 && catchmentEnabled,
  ].filter(Boolean).length

  const zoom = (delta: number) => mapRef.current?.easeTo({ zoom: mapRef.current.getZoom() + delta, duration: 200 })
  const resetBearing = () => mapRef.current?.easeTo({
    bearing: is3D ? DEFAULT_3D_BEARING : 0,
    pitch: is3D ? DEFAULT_3D_PITCH : 0,
    duration: 420,
  })

  const selectedShelter = selectedShelterId ? shelterById.get(selectedShelterId) : null
  const selectedProposed = selectedShelterId && !selectedShelter ? (proposedById.get(selectedShelterId) ?? null) : null
  const selectedResult = selectedShelterId ? resultByShelterId.get(selectedShelterId) : undefined
  const isStressed = selectedShelter ? stressedSet.has(selectedShelter.shelter_id) : false
  const isExpanded = selectedShelter ? expandedSet.has(selectedShelter.shelter_id) : false

  const selectedUtilPct = selectedResult && typeof selectedResult.utilization === 'number'
    ? selectedResult.utilization * 100
    : null
  const selectedLoadPersons = selectedResult && typeof selectedResult.load_persons === 'number'
    ? Math.round(selectedResult.load_persons)
    : null
  const selectedBaseCap = selectedShelter?.capacity ?? 0
  const selectedSolvedCap = selectedResult && typeof selectedResult.capacity_persons === 'number' && selectedResult.capacity_persons > 0
    ? Math.round(selectedResult.capacity_persons)
    : null
  const selectedInferredCap = selectedResult && typeof selectedResult.load_persons === 'number' && typeof selectedResult.utilization === 'number' && selectedResult.utilization > 0.05
    ? Math.round(selectedResult.load_persons / selectedResult.utilization)
    : null
  const selectedExpansionTier = selectedShelter && isExpanded && !isStressed
    ? (expandedTierMap.get(selectedShelter.shelter_id) ?? null)
    : null
  const selectedAuthDelta = selectedShelter && isExpanded && !isStressed
    ? (expandedDeltaMap.get(selectedShelter.shelter_id) ?? 0)
    : 0
  const selectedEffectiveCap = isExpanded && !isStressed
    ? Math.max(selectedSolvedCap ?? 0, selectedInferredCap ?? 0, selectedLoadPersons ?? 0, selectedBaseCap + selectedAuthDelta, selectedBaseCap)
    : (selectedSolvedCap ?? selectedBaseCap)
  const selectedExpansionGain = isExpanded && !isStressed && selectedEffectiveCap > selectedBaseCap
    ? selectedEffectiveCap - selectedBaseCap
    : 0

  const selectedTierTag = formatTierTag(selectedExpansionTier)
  const shelterStatus = isStressed
    ? { tone: 'danger' as const, label: '受灾停用' }
    : isExpanded
      ? {
          tone: 'pine' as const,
          label: selectedUtilPct !== null
            ? `恢复扩容点${selectedTierTag ? ` · ${selectedTierTag}` : ''} · ${selectedUtilPct.toFixed(0)}%`
            : `恢复扩容点${selectedTierTag ? ` · ${selectedTierTag}` : ''}`,
        }
      : selectedUtilPct !== null
        ? selectedUtilPct >= 99.5
          ? { tone: 'full' as const, label: `已满载 · ${selectedUtilPct.toFixed(0)}%` }
          : selectedUtilPct >= 50
            ? { tone: 'ochre' as const, label: `负载紧张 · ${selectedUtilPct.toFixed(0)}%` }
            : { tone: 'pine' as const, label: `余量充裕 · ${selectedUtilPct.toFixed(0)}%` }
        : { tone: 'neutral' as const, label: '正常开放' }

  const bucketCounts = useMemo(() => {
    const counts = { ok: 0, amber: 0, full: 0, damaged: 0 }
    for (const s of shelters) {
      if (stressedSet.has(s.shelter_id)) {
        counts.damaged += 1
        continue
      }
      const u = resultByShelterId.get(s.shelter_id)?.utilization
      const util = typeof u === 'number' ? u : null
      if (util !== null && util >= 0.995) counts.full += 1
      else if (util !== null && util >= 0.5) counts.amber += 1
      else counts.ok += 1
    }
    return counts
  }, [resultByShelterId, shelters, stressedSet])

  const coldScaleCounts = useMemo(() => {
    let large = 0
    let midSmall = 0
    for (const m of builtMetaList) {
      if (m.bucket === 'damaged') continue
      if (m.scale === 'large') large += 1
      else midSmall += 1
    }
    return { large, midSmall }
  }, [builtMetaList])

  const totalVenues = shelters.length + proposedCounts.total
  const visibleTotal = visibleBuiltIds.size + visibleProposedIds.size
  const isFiltered = totalVenues > 0 && visibleTotal < totalVenues

  const filterChecklistItems = useMemo(() => {
    type ChecklistEntry = {
      id: string
      kind: 'virtual' | 'built'
      name: string
      searchBlob: string
      visible: boolean
      metricText: string
      lon: number
      lat: number
      facilityType?: 'permanent' | 'temporary'
      dotClass?: string
    }
    const entries: ChecklistEntry[] = []

    const sortedProposed = [...proposedShelters].sort((a, b) => {
      if (a.facility_type !== b.facility_type) return a.facility_type === 'permanent' ? -1 : 1
      return (b.served_persons || 0) - (a.served_persons || 0)
    })
    for (const s of sortedProposed) {
      const isPerm = s.facility_type === 'permanent'
      entries.push({
        id: s.site_id,
        kind: 'virtual',
        name: s.name || (isPerm ? '拟建永久避难所' : '拟建临时避难所'),
        searchBlob: `${s.name ?? ''} ${s.nearest_community ?? ''} ${isPerm ? '拟建永久 永久' : '拟建临时 临时'}`.toLowerCase(),
        visible: visibleProposedIds.has(s.site_id),
        metricText: `${INT_FMT.format(Math.round(s.served_persons || s.capacity_persons || 0))}人`,
        lon: s.lon,
        lat: s.lat,
        facilityType: isPerm ? 'permanent' : 'temporary',
      })
    }

    const sortedBuilt = [...builtMetaList].sort((a, b) => {
      const rankA = a.isStressed ? 3 : a.isExpanded ? 2 : 0
      const rankB = b.isStressed ? 3 : b.isExpanded ? 2 : 0
      if (rankA !== rankB) return rankB - rankA
      return b.capRaw - a.capRaw
    })
    for (const m of sortedBuilt) {
      const dotClass = m.isStressed
        ? 'is-stressed-ring'
        : m.isExpanded
          ? 'is-double-pine'
          : m.bucket === 'full'
            ? 'is-full'
            : m.bucket === 'amber'
              ? 'is-ochre'
              : m.bucket === 'ok'
                ? 'is-pine'
                : 'is-unsolved'
      entries.push({
        id: m.sid,
        kind: 'built',
        name: m.shelter.name,
        searchBlob: `${m.shelter.name} ${m.shelter.community ?? ''} ${m.shelter.address ?? ''} 现状 已建`.toLowerCase(),
        visible: visibleBuiltIds.has(m.sid),
        metricText: `${INT_FMT.format(Math.round(m.loadPersons ?? m.capRaw))}人`,
        lon: m.shelter.lon,
        lat: m.shelter.lat,
        dotClass,
      })
    }

    const q = filterQuery.trim().toLowerCase()
    if (!q) return entries
    return entries.filter((e) => e.searchBlob.includes(q))
  }, [builtMetaList, filterQuery, proposedShelters, visibleBuiltIds, visibleProposedIds])

  const toggleVenueCheck = (id: string, currentlyVisible: boolean) => {
    if (currentlyVisible) {
      setHiddenVenueIds((prev) => {
        const next = new Set(prev)
        next.add(id)
        return next
      })
    } else {
      ensureVenueVisible(id)
    }
  }

  const selectAllMatchedVenues = () => {
    for (const entry of filterChecklistItems) {
      ensureVenueVisible(entry.id)
    }
  }

  const clearAllMatchedVenues = () => {
    setHiddenVenueIds((prev) => {
      const next = new Set(prev)
      for (const entry of filterChecklistItems) next.add(entry.id)
      return next
    })
  }

  const locateVenueFromFilter = (id: string, lon: number, lat: number) => {
    ensureVenueVisible(id)
    setSelectedShelterId(id)
    const map = mapRef.current
    if (!map) return
    const [tx, ty] = useGcj ? wgs84ToGcj02(lon, lat) : [lon, lat]
    const cur3D = useWorkspace.getState().is3D ?? true
    map.flyTo({
      center: [tx, ty],
      zoom: Math.max(map.getZoom(), 14.6),
      pitch: cur3D ? 54 : 0,
      bearing: cur3D ? -16 : 0,
      offset: [110, 0],
      duration: 760,
      essential: true,
    })
  }

  const applyPresetOnlyVirtual = () => {
    setShowBuiltMaster(false)
    setShowVirtualPerm(true)
    setShowVirtualTemp(true)
    setVisibleScales(new Set<ScaleTier>(['large', 'medium', 'small']))
    setHiddenVenueIds(new Set())
  }

  const applyPresetOnlyDamageAndExpand = () => {
    setShowBuiltMaster(true)
    setHiddenBuckets(new Set(['ok', 'amber', 'full']))
    setShowExpandedBucket(true)
    setShowVirtualPerm(false)
    setShowVirtualTemp(false)
    setVisibleScales(new Set<ScaleTier>(['large', 'medium', 'small']))
    setHiddenVenueIds(new Set())
  }

  const applyPresetOnlyLarge = () => {
    setShowBuiltMaster(true)
    setHiddenBuckets(new Set())
    setShowExpandedBucket(true)
    setShowVirtualPerm(true)
    setShowVirtualTemp(true)
    setVisibleScales(new Set<ScaleTier>(['large']))
    setHiddenVenueIds(new Set())
  }

  const isPresetOnlyVirtual = proposedCounts.total > 0
    && !showBuiltMaster
    && showVirtualPerm
    && showVirtualTemp
    && visibleScales.size === 3
    && hiddenVenueIds.size === 0

  const isPresetOnlyDamageExpand = (stressedShelterIds.length > 0 || expandedShelterIds.length > 0)
    && showBuiltMaster
    && hiddenBuckets.has('ok')
    && hiddenBuckets.has('amber')
    && hiddenBuckets.has('full')
    && !hiddenBuckets.has('damaged')
    && showExpandedBucket
    && hiddenVenueIds.size === 0

  const isPresetOnlyLarge = visibleScales.size === 1
    && visibleScales.has('large')
    && showBuiltMaster
    && hiddenBuckets.size === 0
    && hiddenVenueIds.size === 0

  const anyLoading = loadingAssets.length > 0

  return (
    <section className={`map-stage mp-stage ${agentOpen ? 'is-agent-open' : ''}`} aria-label={`${region.town} 空间决策地图`}>
      <div className="map-canvas" ref={container} />

      {/* Floating visionOS micro-callouts anchored above every 3D shelter crown (0-lag DOM-ref projection) */}
      {mapReady && (calloutItems.length > 0 || proposedCalloutItems.length > 0) && (
        <div
          ref={calloutLayerRef}
          className={`mp-callouts-layer ${is3D ? 'is-3d' : 'is-2d'}`}
          data-morphing="false"
          data-proposed-morphing="false"
          aria-label="避难场所实时标注"
        >
          {calloutItems.map((item) => {
            const tone = item.isStressed
              ? 'damaged'
              : item.isExpanded
                ? 'expanded'
                : item.bucket
            const isSel = item.sid === selectedShelterId
            const isHov = item.sid === hoveredShelterId
            const isMajor = item.isStressed || item.isExpanded || isSel || isHov || item.capRaw >= 1000
            const initialVal = formatFullVal(
              currentValuesRef.current.get(item.sid) ?? item.targetVal,
              item.isStressed,
              false,
            )
            return (
              <button
                key={item.sid}
                type="button"
                data-shelter-id={item.sid}
                className={`mp-callout tone-${tone} ${isMajor ? 'is-major' : 'is-routine'} ${isSel ? 'is-selected' : ''} ${isHov ? 'is-hovered' : ''}`}
                title={`${item.name} · 点击查看详情 · Shift+点击${item.isStressed ? '移出受灾停用' : '加入受灾停用'}`}
                aria-label={`${item.name} ${initialVal}`}
                style={{ visibility: 'hidden' }}
                ref={(el) => {
                  if (el) {
                    calloutRefs.current.set(item.sid, {
                      root: el,
                      pillEl: el.querySelector('.mp-co-pill'),
                      valEl: el.querySelector('.mp-co-val'),
                      deltaEl: el.querySelector('.mp-co-delta'),
                      stemEl: el.querySelector('.mp-co-stem'),
                    })
                  } else {
                    calloutRefs.current.delete(item.sid)
                  }
                }}
                onMouseEnter={() => setPillHoveredId(item.sid)}
                onMouseLeave={() => setPillHoveredId((prev) => (prev === item.sid ? null : prev))}
                onClick={(e) => {
                  e.stopPropagation()
                  if (e.shiftKey) {
                    toggleStressedShelter(item.sid)
                    return
                  }
                  setSelectedShelterId(item.sid)
                }}
              >
                <span className="mp-co-pill">
                  <i className={`mp-co-dot ${item.isExpanded && !item.isStressed ? 'is-double' : ''} ${item.isStressed ? 'is-pulse' : ''}`} aria-hidden="true" />
                  <span className="mp-co-name">{item.shortName}</span>
                  <span className="mp-co-val num">{initialVal}</span>
                  <span className="mp-co-delta num" aria-hidden="true" />
                </span>
                <span className="mp-co-stem" aria-hidden="true" />
              </button>
            )
          })}
          {proposedCalloutItems.map((vItem) => {
            const isPerm = vItem.facilityType === 'permanent'
            const tone = isPerm ? 'vperm' : 'vtemp'
            const isSel = vItem.siteId === selectedShelterId
            const isHov = vItem.siteId === hoveredShelterId
            const initialVal = formatFullVal(
              proposedValuesRef.current.get(vItem.siteId) ?? vItem.servedPersons,
              false,
              false,
            )
            const badgeLabel = isPerm ? '拟建永久' : '拟建临时'
            return (
              <button
                key={vItem.siteId}
                type="button"
                data-proposed-id={vItem.siteId}
                data-facility-type={vItem.facilityType}
                className={`mp-callout is-major is-virtual tone-${tone} ${isSel ? 'is-selected' : ''} ${isHov ? 'is-hovered' : ''}`}
                title={`${vItem.name}（规划拟建 · 未建设）· 点击查看选址参数`}
                aria-label={`${badgeLabel} ${vItem.name} ${initialVal}`}
                style={{ visibility: 'hidden' }}
                ref={(el) => {
                  if (el) {
                    calloutRefs.current.set(vItem.siteId, {
                      root: el,
                      pillEl: el.querySelector('.mp-co-pill'),
                      valEl: el.querySelector('.mp-co-val'),
                      deltaEl: null,
                      stemEl: el.querySelector('.mp-co-stem'),
                    })
                  } else {
                    calloutRefs.current.delete(vItem.siteId)
                  }
                }}
                onMouseEnter={() => setPillHoveredId(vItem.siteId)}
                onMouseLeave={() => setPillHoveredId((prev) => (prev === vItem.siteId ? null : prev))}
                onClick={(e) => {
                  e.stopPropagation()
                  setSelectedShelterId(vItem.siteId)
                }}
              >
                <span className="mp-co-pill">
                  <i className="mp-co-dot" aria-hidden="true" />
                  <span className={`mp-co-vbadge is-${vItem.facilityType}`}>{badgeLabel}</span>
                  <span className="mp-co-name">{vItem.shortName}</span>
                  <span className="mp-co-val num">{initialVal}</span>
                </span>
                <span className="mp-co-stem" aria-hidden="true" />
              </button>
            )
          })}
        </div>
      )}

      {!mapReady && (
        <div className="mp-status-banner" role="status">
          <LoaderCircle size={14} className="spin" />
          <span>正在载入空间地图…</span>
        </div>
      )}

      {tileFallbackNotice && (
        <div className="mp-status-banner is-notice" role="status">
          <span>在线底图受限，已自动切换为极简路网底图</span>
          <button type="button" onClick={() => setTileFallbackNotice(false)} aria-label="关闭提示"><X size={13} /></button>
        </div>
      )}

      {/* Right floating glass camera & zoom stack (clears top-right KPI cards & bottom-right AgentDock) */}
      <div className="map-top-right mp-top-right">
        <div className="mp-zoom-rail" role="group" aria-label="地图视角控制">
          <button type="button" title="放大" aria-label="放大" onClick={() => zoom(1)}><Plus size={15} /></button>
          <button type="button" title="缩小" aria-label="缩小" onClick={() => zoom(-1)}><Minus size={15} /></button>
          <button type="button" title="回到全区视野" aria-label="回到全区视野" onClick={() => fitRegionOverview()}><LocateFixed size={14} /></button>
          <button type="button" title="重置视角朝向" aria-label="重置视角朝向" onClick={resetBearing}><Compass size={14} /></button>
        </div>
      </div>

      {/* Floating visionOS glass Shelter Card (docked beside left PlanPanel) */}
      {selectedShelter && (
        <aside className={`mp-shelter-card tone-${shelterStatus.tone}`} role="dialog" aria-label="避难场所详情">
          <div className="mp-sc-topline">
            <span className={`mp-sc-badge tone-${shelterStatus.tone}`}>
              <i className={isExpanded && !isStressed ? 'is-double' : ''} />
              {shelterStatus.label}
            </span>
            <button
              type="button"
              className="mp-icon-close"
              onClick={() => setSelectedShelterId(null)}
              aria-label="关闭场所卡片"
            >
              <X size={14} />
            </button>
          </div>

          <div className="mp-sc-header">
            <strong>{selectedShelter.name}</strong>
            {(selectedShelter.community || selectedShelter.area_sqm) && (
              <small>
                {selectedShelter.community || region.town}
                {selectedShelter.area_sqm ? ` · ${Math.round(selectedShelter.area_sqm).toLocaleString('zh-CN')} ㎡` : ''}
              </small>
            )}
          </div>

          <div className="mp-sc-compact-stats">
            <div>
              <span>有效容量</span>
              <b>
                <span className="num">{selectedEffectiveCap.toLocaleString('zh-CN')}</span> <small>人</small>
                {selectedExpansionGain > 0 && (
                  <em className="mp-sc-exp-chip num">
                    +{selectedExpansionGain.toLocaleString('zh-CN')}{selectedTierTag ? `·${selectedTierTag}` : ''}
                  </em>
                )}
              </b>
            </div>
            <div className="is-right">
              <span>承载率</span>
              {isStressed ? (
                <b className="tone-danger">
                  {selectedLoadPersons !== null && selectedLoadPersons > 0
                    ? <>原 <span className="num">{selectedLoadPersons.toLocaleString('zh-CN')}</span> 人 · 停用</>
                    : '停用置零'}
                </b>
              ) : selectedUtilPct !== null ? (
                <b>
                  <span className="num">{selectedUtilPct.toFixed(0)}%</span>
                  {selectedLoadPersons !== null && <small>（{selectedLoadPersons.toLocaleString('zh-CN')} 人）</small>}
                </b>
              ) : (
                <b className="is-muted">待评估</b>
              )}
            </div>
          </div>

          <div className="mp-sc-track" aria-hidden="true">
            <div
              className={`mp-sc-fill tone-${shelterStatus.tone}`}
              style={{
                width: isStressed
                  ? '100%'
                  : selectedUtilPct !== null
                    ? `${Math.min(100, Math.max(3, selectedUtilPct))}%`
                    : '0%',
              }}
            />
          </div>

          <button
            type="button"
            className={`mp-sc-action ${isStressed ? 'is-active' : ''}`}
            onClick={() => toggleStressedShelter(selectedShelter.shelter_id)}
          >
            <AlertTriangle size={13} />
            <span>
              {isStressed
                ? `移出受灾停用（已选 ${stressedShelterIds.length} 处）`
                : `+ 加入受灾停用（当前 ${stressedShelterIds.length} 处）`}
            </span>
          </button>
          <p className="mp-sc-hint"><kbd>Shift</kbd> + 点击柱体或标注可快速多选停用</p>
        </aside>
      )}

      {/* Floating visionOS Blueprint Detail Card for clickable planned virtual shelters */}
      {selectedProposed && (() => {
        const isPerm = selectedProposed.facility_type === 'permanent'
        const vTone = isPerm ? 'vperm' : 'vtemp'
        const utilPct = Math.round(Math.max(0, selectedProposed.utilization) * 100)
        return (
          <aside className={`mp-shelter-card is-virtual tone-${vTone}`} role="dialog" aria-label="规划拟建点位详情">
            <div className="mp-sc-topline">
              <span className={`mp-sc-badge tone-${vTone}`}>
                <i className={`mp-vdot is-${vTone}`} aria-hidden="true" />
                规划拟建 · 未建设
              </span>
              <button
                type="button"
                className="mp-icon-close"
                onClick={() => setSelectedShelterId(null)}
                aria-label="关闭虚拟规划卡片"
              >
                <X size={14} />
              </button>
            </div>

            <div className="mp-sc-header">
              <strong>{selectedProposed.name}</strong>
              <div className="mp-vc-type-row">
                <span className={`mp-vc-type-pill is-${selectedProposed.facility_type}`}>
                  {isPerm ? '拟建永久固定避难所' : '拟建临时应急避难所'}
                </span>
                {selectedProposed.nearest_community && (
                  <span className="mp-vc-community">{selectedProposed.nearest_community}</span>
                )}
              </div>
            </div>

            <div className="mp-vc-grid">
              <div className="mp-vc-cell">
                <span>规划容量</span>
                <b><span className="num">{Math.round(selectedProposed.capacity_persons).toLocaleString('zh-CN')}</span> <small>人</small></b>
              </div>
              <div className="mp-vc-cell is-right">
                <span>预计承接</span>
                <b className={`tone-${vTone}`}><span className="num">{Math.round(selectedProposed.served_persons).toLocaleString('zh-CN')}</span> <small>人</small></b>
              </div>
              <div className="mp-vc-cell">
                <span>设施利用率</span>
                <b><span className="num">{utilPct}%</span></b>
              </div>
              <div className="mp-vc-cell is-right">
                <span>建设成本</span>
                <b><span className="num">{selectedProposed.cost_units}</span> <small>单位</small></b>
              </div>
            </div>

            <div className="mp-sc-track" aria-hidden="true">
              <div
                className={`mp-sc-fill tone-${vTone}`}
                style={{ width: `${Math.min(100, Math.max(4, utilPct))}%` }}
              />
            </div>

            <div className="mp-vc-meta-row">
              <span>覆盖半径 <b className="num">{Math.round(selectedProposed.catchment_radius_m)} m</b></span>
              <span>惠及 <b className="num">{selectedProposed.covered_nodes}</b> 个 100m 网格</span>
            </div>
          </aside>
        )
      })()}

      {/* Floating glass Layer Control Popover (offset to clear left PlanPanel & bottom switcher) */}
      {layerPanelOpen && (
        <div
          className={`mp-layer-panel ${selectedProposed ? 'has-vcard-above' : selectedShelter ? 'has-card-above' : ''}`}
          role="dialog"
          aria-label="图层与地形"
        >
          <div className="mp-lp-head">
            <strong>图层与地形</strong>
            <button
              type="button"
              className="mp-icon-close"
              onClick={() => setLayerPanelOpen(false)}
              aria-label="关闭图层面板"
            >
              <X size={14} />
            </button>
          </div>

          <div className="mp-lp-body">
            {/* Group 1: Population & 3D Terrain */}
            {availableLayerIds.has('population_heatmap') && (
              <div className="mp-lp-group">
                <div className="mp-lp-group-title">
                  <span>人口与地形</span>
                </div>

                <button
                  type="button"
                  role="switch"
                  aria-checked={showPop3D}
                  className={`mp-layer-item ${showPop3D ? 'is-on' : ''}`}
                  onClick={handleTogglePop3D}
                >
                  <span className="mp-swatch is-extrusion" aria-hidden="true">
                    <Box size={11} strokeWidth={2.3} />
                  </span>
                  <span className="mp-layer-copy">
                    <strong>人口地形 3D</strong>
                    <small>高度按人口密度三维拉伸</small>
                  </span>
                  <span className={`mp-ios-switch ${showPop3D ? 'is-on' : ''}`} aria-hidden="true">
                    <i />
                  </span>
                </button>

                <button
                  type="button"
                  role="switch"
                  aria-checked={heatmapOn}
                  className={`mp-layer-item ${heatmapOn ? 'is-on' : ''}`}
                  onClick={() => toggleExactLayer('population_heatmap')}
                >
                  <span className="mp-swatch is-ramp" aria-hidden="true" />
                  <span className="mp-layer-copy">
                    <strong>人口热力</strong>
                    <small>地表人口热力</small>
                  </span>
                  <span className={`mp-ios-switch ${heatmapOn ? 'is-on' : ''}`} aria-hidden="true">
                    <i />
                  </span>
                </button>

                <div className={`mp-opacity-row ${!heatmapOn && !showPop3D ? 'is-dim' : ''}`}>
                  <span>图层透明度</span>
                  <input
                    type="range"
                    min={0.15}
                    max={0.85}
                    step={0.05}
                    value={heatmapOpacity}
                    onChange={(e) => {
                      const val = Number(e.target.value)
                      setHeatmapOpacity(val)
                      if (!heatmapOn && !showPop3D && val > 0.15) toggleExactLayer('population_heatmap')
                    }}
                    aria-label="人口图层透明度"
                  />
                  <b className="num">{Math.round(((heatmapOn || showPop3D) ? heatmapOpacity : 0) * 100)}%</b>
                </div>

                <button
                  type="button"
                  role="switch"
                  aria-checked={popGridOn}
                  className={`mp-layer-item ${popGridOn ? 'is-on' : ''}`}
                  onClick={() => toggleExactLayer('population_grid')}
                >
                  <span className="mp-swatch is-grid" aria-hidden="true" />
                  <span className="mp-layer-copy">
                    <strong>人口栅格点</strong>
                    <small>100米网格点</small>
                  </span>
                  <span className={`mp-ios-switch ${popGridOn ? 'is-on' : ''}`} aria-hidden="true">
                    <i />
                  </span>
                </button>
              </div>
            )}

            {/* Group 2: Accessibility */}
            {(availableLayerIds.has(coverageLayerId) || availableLayerIds.has(gapsLayerId)) && (
              <div className="mp-lp-group">
                <div className="mp-lp-group-title">
                  <span>可达性分析</span>
                  <small className="mp-walk-sync">当前 <b className="num">{walkMin}</b> 分钟</small>
                </div>

                {availableLayerIds.has(coverageLayerId) && (
                  <button
                    type="button"
                    role="switch"
                    aria-checked={coverageOn}
                    className={`mp-layer-item ${coverageOn ? 'is-on' : ''}`}
                    onClick={() => togglePrefixLayer('coverage_', coverageLayerId)}
                  >
                    <span className="mp-swatch is-coverage" aria-hidden="true" />
                    <span className="mp-layer-copy">
                      <strong>步行可达圈</strong>
                      <small><span className="num">{walkMin}</span> 分钟步行可达范围</small>
                    </span>
                    <span className={`mp-ios-switch ${coverageOn ? 'is-on' : ''}`} aria-hidden="true">
                      <i />
                    </span>
                  </button>
                )}

                {availableLayerIds.has(gapsLayerId) && (
                  <button
                    type="button"
                    role="switch"
                    aria-checked={gapsOn}
                    className={`mp-layer-item ${gapsOn ? 'is-on' : ''}`}
                    onClick={() => togglePrefixLayer('access_gaps_', gapsLayerId)}
                  >
                    <span className="mp-swatch is-gap" aria-hidden="true" />
                    <span className="mp-layer-copy">
                      <strong>步行盲区</strong>
                      <small>超出 <span className="num">{walkMin}</span> 分钟服务缺口</small>
                    </span>
                    <span className={`mp-ios-switch ${gapsOn ? 'is-on' : ''}`} aria-hidden="true">
                      <i />
                    </span>
                  </button>
                )}

                {proposedCounts.total > 0 && (
                  <button
                    type="button"
                    role="switch"
                    aria-checked={catchmentEnabled}
                    className={`mp-layer-item ${catchmentEnabled ? 'is-on' : ''}`}
                    onClick={() => setCatchmentEnabled((v) => !v)}
                  >
                    <span className="mp-swatch is-catchment" aria-hidden="true" />
                    <span className="mp-layer-copy">
                      <strong>规划覆盖半径圈</strong>
                      <small>拟建点位步行服务覆盖网</small>
                    </span>
                    <span className={`mp-ios-switch ${catchmentEnabled ? 'is-on' : ''}`} aria-hidden="true">
                      <i />
                    </span>
                  </button>
                )}
              </div>
            )}

            {/* Group 3: Base elements */}
            <div className="mp-lp-group">
              <div className="mp-lp-group-title">
                <span>底图要素</span>
              </div>

              {availableLayerIds.has('road_edges') && (
                <button
                  type="button"
                  role="switch"
                  aria-checked={roadsOn}
                  disabled={basemapStyle === 'local_vector'}
                  className={`mp-layer-item ${roadsOn ? 'is-on' : ''}`}
                  onClick={() => toggleExactLayer('road_edges')}
                >
                  <span className="mp-swatch is-road" aria-hidden="true" />
                  <span className="mp-layer-copy">
                    <strong>步行路网</strong>
                    <small>{basemapStyle === 'local_vector' ? '极简底图默认开启' : '街道步行可达路网'}</small>
                  </span>
                  <span className={`mp-ios-switch ${roadsOn ? 'is-on' : ''}`} aria-hidden="true">
                    <i />
                  </span>
                </button>
              )}

              {(availableLayerIds.has('boundary') || availableLayerIds.has('analysis_area')) && (
                <button
                  type="button"
                  role="switch"
                  aria-checked={boundaryOn}
                  className={`mp-layer-item ${boundaryOn ? 'is-on' : ''}`}
                  onClick={toggleBoundaryGroup}
                >
                  <span className="mp-swatch is-boundary" aria-hidden="true" />
                  <span className="mp-layer-copy">
                    <strong>分析边界</strong>
                    <small>街道评估范围边界</small>
                  </span>
                  <span className={`mp-ios-switch ${boundaryOn ? 'is-on' : ''}`} aria-hidden="true">
                    <i />
                  </span>
                </button>
              )}
            </div>
          </div>

          <div className="mp-lp-foot">
            <span>底图样式</span>
            <div className="mp-basemap-switch" role="group" aria-label="底图切换">
              <button
                type="button"
                className={basemapStyle === 'amap_light' ? 'active' : ''}
                onClick={() => setBasemapStyle('amap_light')}
              >
                高德亮色底图
              </button>
              <button
                type="button"
                className={basemapStyle === 'local_vector' ? 'active' : ''}
                onClick={() => setBasemapStyle('local_vector')}
              >
                极简路网底图
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Floating glass Selective Shelter Display Filter Popover (mutually exclusive with Layer Control) */}
      {filterPanelOpen && (
        <div
          className={`mp-filter-panel ${selectedProposed ? 'has-vcard-above' : selectedShelter ? 'has-card-above' : ''}`}
          role="dialog"
          aria-label="避难所显示筛选"
        >
          <div className="mp-lp-head">
            <div className="mp-fp-head-title">
              <strong>避难所显示筛选</strong>
              <span className="mp-fp-count num">{visibleTotal}/{totalVenues} 处</span>
            </div>
            <div className="mp-fp-head-actions">
              {isFiltered && (
                <button type="button" className="mp-fp-reset" onClick={resetAllFilters}>
                  重置全部
                </button>
              )}
              <button
                type="button"
                className="mp-icon-close"
                onClick={() => setFilterPanelOpen(false)}
                aria-label="关闭筛选面板"
              >
                <X size={14} />
              </button>
            </div>
          </div>

          <div className="mp-fp-body">
            {/* Section 1: Quick Presets */}
            <div className="mp-fp-section">
              <span className="mp-fp-label">快捷视图</span>
              <div className="mp-fp-chips">
                <button
                  type="button"
                  className={`mp-fp-chip ${!isFiltered ? 'is-active' : ''}`}
                  onClick={resetAllFilters}
                >
                  全部显示
                </button>
                {proposedCounts.total > 0 && (
                  <button
                    type="button"
                    className={`mp-fp-chip is-vtemp ${isPresetOnlyVirtual ? 'is-active' : ''}`}
                    onClick={applyPresetOnlyVirtual}
                  >
                    仅看拟建新建
                  </button>
                )}
                {(stressedShelterIds.length > 0 || expandedShelterIds.length > 0) && (
                  <button
                    type="button"
                    className={`mp-fp-chip is-pine ${isPresetOnlyDamageExpand ? 'is-active' : ''}`}
                    onClick={applyPresetOnlyDamageAndExpand}
                  >
                    仅看受灾与扩容
                  </button>
                )}
                <button
                  type="button"
                  className={`mp-fp-chip ${isPresetOnlyLarge ? 'is-active' : ''}`}
                  onClick={applyPresetOnlyLarge}
                >
                  仅看大型骨干 (≥1500人)
                </button>
              </div>
            </div>

            {/* Section 2: Category & Capacity Scale */}
            <div className="mp-fp-section">
              <span className="mp-fp-label">类别与容量规模</span>
              <div className="mp-fp-chips" role="group" aria-label="场所类别筛选">
                {proposedCounts.total > 0 ? (
                  <>
                    <button
                      type="button"
                      aria-pressed={showBuiltMaster}
                      className={`mp-fp-chip ${showBuiltMaster ? 'is-active' : 'is-off'}`}
                      onClick={() => setShowBuiltMaster((v) => !v)}
                    >
                      <i className="mp-dot is-unsolved" aria-hidden="true" />
                      <span>现状已建</span>
                      <b className="num">{shelters.length}</b>
                    </button>
                    <button
                      type="button"
                      aria-pressed={showVirtualPerm}
                      className={`mp-fp-chip is-vperm ${showVirtualPerm ? 'is-active' : 'is-off'}`}
                      onClick={() => setShowVirtualPerm((v) => !v)}
                    >
                      <i className="mp-vdot is-vperm" aria-hidden="true" />
                      <span>拟建永久</span>
                      <b className="num">{proposedCounts.permanent}</b>
                    </button>
                    <button
                      type="button"
                      aria-pressed={showVirtualTemp}
                      className={`mp-fp-chip is-vtemp ${showVirtualTemp ? 'is-active' : 'is-off'}`}
                      onClick={() => setShowVirtualTemp((v) => !v)}
                    >
                      <i className="mp-vdot is-vtemp" aria-hidden="true" />
                      <span>拟建临时</span>
                      <b className="num">{proposedCounts.temporary}</b>
                    </button>
                  </>
                ) : resultRows.length > 0 ? (
                  <>
                    <button
                      type="button"
                      aria-pressed={showBuiltMaster && visibleBucketSet.has('ok')}
                      className={`mp-fp-chip ${showBuiltMaster && visibleBucketSet.has('ok') ? 'is-active' : 'is-off'}`}
                      onClick={() => toggleBucket('ok')}
                    >
                      <i className="mp-dot is-pine" aria-hidden="true" />
                      <span>余量</span>
                      <b className="num">{bucketCounts.ok}</b>
                    </button>
                    <button
                      type="button"
                      aria-pressed={showBuiltMaster && visibleBucketSet.has('amber')}
                      className={`mp-fp-chip ${showBuiltMaster && visibleBucketSet.has('amber') ? 'is-active' : 'is-off'}`}
                      onClick={() => toggleBucket('amber')}
                    >
                      <i className="mp-dot is-ochre" aria-hidden="true" />
                      <span>紧张</span>
                      <b className="num">{bucketCounts.amber}</b>
                    </button>
                    <button
                      type="button"
                      aria-pressed={showBuiltMaster && visibleBucketSet.has('full')}
                      className={`mp-fp-chip ${showBuiltMaster && visibleBucketSet.has('full') ? 'is-active' : 'is-off'}`}
                      onClick={() => toggleBucket('full')}
                    >
                      <i className="mp-dot is-full" aria-hidden="true" />
                      <span>满载</span>
                      <b className="num">{bucketCounts.full}</b>
                    </button>
                    <button
                      type="button"
                      aria-pressed={showBuiltMaster && showExpandedBucket}
                      className={`mp-fp-chip is-pine ${showBuiltMaster && showExpandedBucket ? 'is-active' : 'is-off'}`}
                      onClick={() => { setShowBuiltMaster(true); setShowExpandedBucket((v) => !v) }}
                    >
                      <i className="mp-dot is-double-pine" aria-hidden="true" />
                      <span>扩容</span>
                      <b className="num">{expandedSet.size}</b>
                    </button>
                    <button
                      type="button"
                      aria-pressed={showBuiltMaster && visibleBucketSet.has('damaged')}
                      className={`mp-fp-chip is-danger ${showBuiltMaster && visibleBucketSet.has('damaged') ? 'is-active' : 'is-off'}`}
                      onClick={() => toggleBucket('damaged')}
                    >
                      <i className="mp-dot is-stressed-ring" aria-hidden="true" />
                      <span>受灾</span>
                      <b className="num">{bucketCounts.damaged}</b>
                    </button>
                  </>
                ) : (
                  <>
                    <button
                      type="button"
                      aria-pressed={showBuiltMaster && visibleBucketSet.has('ok')}
                      className={`mp-fp-chip ${showBuiltMaster && visibleBucketSet.has('ok') ? 'is-active' : 'is-off'}`}
                      onClick={() => toggleBucket('ok')}
                    >
                      <i className="mp-dot is-unsolved" aria-hidden="true" />
                      <span>现状已建</span>
                      <b className="num">{shelters.length - stressedSet.size}</b>
                    </button>
                    {stressedSet.size > 0 && (
                      <button
                        type="button"
                        aria-pressed={showBuiltMaster && visibleBucketSet.has('damaged')}
                        className={`mp-fp-chip is-danger ${showBuiltMaster && visibleBucketSet.has('damaged') ? 'is-active' : 'is-off'}`}
                        onClick={() => toggleBucket('damaged')}
                      >
                        <i className="mp-dot is-stressed-ring" aria-hidden="true" />
                        <span>受灾停用</span>
                        <b className="num">{stressedSet.size}</b>
                      </button>
                    )}
                  </>
                )}
              </div>

              <div className="mp-fp-chips" role="group" aria-label="容量规模筛选">
                <button
                  type="button"
                  aria-pressed={visibleScales.size === 3}
                  className={`mp-fp-chip ${visibleScales.size === 3 ? 'is-active' : ''}`}
                  onClick={() => setVisibleScales(new Set<ScaleTier>(['large', 'medium', 'small']))}
                >
                  全部规模
                </button>
                <button
                  type="button"
                  aria-pressed={visibleScales.size < 3 && visibleScales.has('large')}
                  className={`mp-fp-chip ${visibleScales.size < 3 && visibleScales.has('large') ? 'is-active' : ''}`}
                  onClick={() => toggleScalePill('large')}
                >
                  大型 ≥1500
                </button>
                <button
                  type="button"
                  aria-pressed={visibleScales.size < 3 && visibleScales.has('medium')}
                  className={`mp-fp-chip ${visibleScales.size < 3 && visibleScales.has('medium') ? 'is-active' : ''}`}
                  onClick={() => toggleScalePill('medium')}
                >
                  中型 300–1499
                </button>
                <button
                  type="button"
                  aria-pressed={visibleScales.size < 3 && visibleScales.has('small')}
                  className={`mp-fp-chip ${visibleScales.size < 3 && visibleScales.has('small') ? 'is-active' : ''}`}
                  onClick={() => toggleScalePill('small')}
                >
                  小型 &lt;300
                </button>
              </div>
            </div>

            {/* Section 3: Searchable Individual Venue Checklist */}
            <div className="mp-fp-section">
              <div className="mp-fp-label-row">
                <span className="mp-fp-label">按场所勾选显隐</span>
                <div className="mp-fp-mini-actions">
                  <button type="button" onClick={selectAllMatchedVenues}>全选当前</button>
                  <button type="button" onClick={clearAllMatchedVenues}>清空当前</button>
                </div>
              </div>

              <div className="mp-fp-search">
                <Search size={12} className="mp-fp-search-icon" aria-hidden="true" />
                <input
                  type="text"
                  value={filterQuery}
                  onChange={(e) => setFilterQuery(e.target.value)}
                  placeholder="搜索避难所名称或片区…"
                  aria-label="搜索避难所名称或片区"
                />
                {filterQuery && (
                  <button
                    type="button"
                    className="mp-fp-search-clear"
                    onClick={() => setFilterQuery('')}
                    aria-label="清空搜索"
                  >
                    <X size={11} />
                  </button>
                )}
              </div>

              <div className="mp-fp-list" role="list" aria-label="避难所显隐列表">
                {filterChecklistItems.length === 0 ? (
                  <div className="mp-fp-empty">未匹配到相关避难场所</div>
                ) : (
                  filterChecklistItems.map((entry) => (
                    <div
                      key={entry.id}
                      role="listitem"
                      className={`mp-fp-row ${entry.visible ? '' : 'is-hidden'}`}
                    >
                      <label className="mp-fp-check-label" title={entry.name}>
                        <input
                          type="checkbox"
                          className="mp-fp-checkbox"
                          checked={entry.visible}
                          onChange={() => toggleVenueCheck(entry.id, entry.visible)}
                        />
                        {entry.kind === 'virtual' ? (
                          <span className={`mp-fp-vtag is-${entry.facilityType}`}>
                            {entry.facilityType === 'permanent' ? '永' : '临'}
                          </span>
                        ) : (
                          <i className={`mp-dot ${entry.dotClass}`} aria-hidden="true" />
                        )}
                        <span className="mp-fp-name">{entry.name}</span>
                        <span className="mp-fp-cap num">{entry.metricText}</span>
                      </label>
                      <button
                        type="button"
                        className="mp-fp-locate"
                        title={`定位到 ${entry.name}`}
                        aria-label={`定位 ${entry.name}`}
                        onClick={() => locateVenueFromFilter(entry.id, entry.lon, entry.lat)}
                      >
                        <LocateFixed size={12} />
                      </button>
                    </div>
                  ))
                )}
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Bottom-left single-line floating glass interactive legend + 3D, Filter & Layer pills */}
      <div className="map-bottom-left mp-bottom-left">
        <div className="mp-legend-strip">
          {proposedCounts.total > 0 ? (
            <div className="mp-legend-buckets" role="group" aria-label="选址新建规划图例筛选">
              <button
                type="button"
                aria-pressed={showBuiltMaster}
                className={`mp-bucket-btn ${!showBuiltMaster ? 'is-muted' : ''}`}
                onClick={() => setShowBuiltMaster((v) => !v)}
                title="点击显示或隐藏现状已建避难所"
              >
                <i className="mp-dot is-unsolved" />
                <span>现状已建 <b className="num">{shelters.length}</b></span>
              </button>
              <button
                type="button"
                aria-pressed={showVirtualPerm}
                className={`mp-bucket-btn ${proposedCounts.permanent > 0 ? 'is-vperm-txt' : 'is-zero'} ${!showVirtualPerm ? 'is-muted' : ''}`}
                onClick={() => setShowVirtualPerm((v) => !v)}
                title="点击显示或隐藏拟建永久避难所"
              >
                <i className="mp-vdot is-vperm" aria-hidden="true" />
                <span>拟建永久 <b className="num">{proposedCounts.permanent}</b></span>
              </button>
              <button
                type="button"
                aria-pressed={showVirtualTemp}
                className={`mp-bucket-btn ${proposedCounts.temporary > 0 ? 'is-vtemp-txt' : 'is-zero'} ${!showVirtualTemp ? 'is-muted' : ''}`}
                onClick={() => setShowVirtualTemp((v) => !v)}
                title="点击显示或隐藏拟建临时避难所"
              >
                <i className="mp-vdot is-vtemp" aria-hidden="true" />
                <span>拟建临时 <b className="num">{proposedCounts.temporary}</b></span>
              </button>
            </div>
          ) : resultRows.length === 0 ? (
            <div className="mp-legend-buckets" role="group" aria-label="避难场所规模筛选">
              <button
                type="button"
                aria-pressed={showBuiltMaster && visibleScales.has('large')}
                className={`mp-bucket-btn ${!showBuiltMaster || !visibleScales.has('large') ? 'is-muted' : ''}`}
                onClick={() => toggleColdScaleGroup('large')}
                title="点击显示或隐藏大型避难所 (≥1500人)"
              >
                <i className="mp-dot is-unsolved" />
                <span>大型 ≥1500人 <b className="num">{coldScaleCounts.large}</b></span>
              </button>
              <button
                type="button"
                aria-pressed={showBuiltMaster && (visibleScales.has('medium') || visibleScales.has('small'))}
                className={`mp-bucket-btn ${!showBuiltMaster || (!visibleScales.has('medium') && !visibleScales.has('small')) ? 'is-muted' : ''}`}
                onClick={() => toggleColdScaleGroup('midsmall')}
                title="点击显示或隐藏中小型避难所 (<1500人)"
              >
                <i className="mp-dot is-pine" />
                <span>中小型 <b className="num">{coldScaleCounts.midSmall}</b></span>
              </button>
              {stressedShelterIds.length > 0 && (
                <button
                  type="button"
                  aria-pressed={showBuiltMaster && visibleBucketSet.has('damaged')}
                  className={`mp-bucket-btn is-danger-txt ${!showBuiltMaster || !visibleBucketSet.has('damaged') ? 'is-muted' : ''}`}
                  onClick={() => toggleBucket('damaged')}
                  title="点击显示或隐藏受灾停用场所"
                >
                  <i className="mp-dot is-stressed-ring" />
                  <span>受灾停用 <b className="num">{stressedShelterIds.length}</b></span>
                </button>
              )}
              <span className="mp-walk-caption">
                · <b className="num">{walkMin}</b>分
              </span>
            </div>
          ) : (
            <div className="mp-legend-buckets" role="group" aria-label="场所承载状态图例筛选">
              <button
                type="button"
                aria-pressed={showBuiltMaster && visibleBucketSet.has('ok')}
                className={`mp-bucket-btn ${!showBuiltMaster || !visibleBucketSet.has('ok') ? 'is-muted' : ''}`}
                onClick={() => toggleBucket('ok')}
                title="点击筛选余量充裕场所 (<50%)"
              >
                <i className="mp-dot is-pine" />
                <span>余量 <b className="num">{bucketCounts.ok}</b></span>
              </button>
              <button
                type="button"
                aria-pressed={showBuiltMaster && visibleBucketSet.has('amber')}
                className={`mp-bucket-btn ${!showBuiltMaster || !visibleBucketSet.has('amber') ? 'is-muted' : ''}`}
                onClick={() => toggleBucket('amber')}
                title="点击筛选负载紧张场所 (50%–99%)"
              >
                <i className="mp-dot is-ochre" />
                <span>紧张 <b className="num">{bucketCounts.amber}</b></span>
              </button>
              <button
                type="button"
                aria-pressed={showBuiltMaster && visibleBucketSet.has('full')}
                className={`mp-bucket-btn ${!showBuiltMaster || !visibleBucketSet.has('full') ? 'is-muted' : ''}`}
                onClick={() => toggleBucket('full')}
                title="点击筛选满载场所 (100%)"
              >
                <i className="mp-dot is-full" />
                <span>满载 <b className="num">{bucketCounts.full}</b></span>
              </button>
              <button
                type="button"
                aria-pressed={showBuiltMaster && visibleBucketSet.has('damaged')}
                className={`mp-bucket-btn ${bucketCounts.damaged > 0 ? 'is-danger-txt' : 'is-zero'} ${!showBuiltMaster || !visibleBucketSet.has('damaged') ? 'is-muted' : ''}`}
                onClick={() => toggleBucket('damaged')}
                title="点击筛选受灾停用场所"
              >
                <i className="mp-dot is-stressed-ring" />
                <span>受灾停用 <b className="num">{bucketCounts.damaged}</b></span>
              </button>
              <button
                type="button"
                aria-pressed={showBuiltMaster && showExpandedBucket}
                className={`mp-bucket-btn ${expandedSet.size > 0 ? 'is-pine-txt' : 'is-zero'} ${!showBuiltMaster || !showExpandedBucket ? 'is-muted' : ''}`}
                onClick={() => { setShowBuiltMaster(true); setShowExpandedBucket((v) => !v) }}
                title="点击筛选恢复方案选中扩容场所"
              >
                <i className="mp-dot is-double-pine" />
                <span>扩容 <b className="num">{expandedSet.size}</b></span>
              </button>
            </div>
          )}

          <span className="mp-hairline-sep" aria-hidden="true" />

          <button
            type="button"
            className={`mp-pill-toggle ${is3D ? 'is-3d-on' : ''}`}
            onClick={toggle3D}
            aria-pressed={is3D}
            title={is3D ? '当前 3D 地形视角（点击切换 2D）' : '当前 2D 平面视角（点击开启 3D）'}
          >
            <Box size={12} />
            <span className="num">3D</span>
          </button>

          <button
            type="button"
            className={`mp-filter-trigger ${filterPanelOpen ? 'is-open' : isFiltered ? 'is-filtered' : ''}`}
            onClick={toggleFilterPanel}
            aria-expanded={filterPanelOpen}
            title="选择性筛选显示避难场所"
          >
            <SlidersHorizontal size={12} />
            <span>筛选</span>
            {isFiltered && <b className="num">{visibleTotal}/{totalVenues}</b>}
          </button>

          <button
            type="button"
            className={`mp-layer-trigger ${layerPanelOpen ? 'is-open' : ''}`}
            onClick={toggleLayerPanel}
            aria-expanded={layerPanelOpen}
          >
            <Layers size={12} />
            <span>图层</span>
            <b className="num">{activeOverlayCount}</b>
          </button>

          {anyLoading && <LoaderCircle size={12} className="spin mp-inline-spin" aria-label="正在加载图层" />}
        </div>
      </div>
    </section>
  )
}
