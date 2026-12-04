import { useEffect, useMemo, useRef, useState } from 'react'
import * as maplibregl from 'maplibre-gl'
import type { GeoJSONSource, Map as MapLibreMap } from 'maplibre-gl'
import type { FeatureCollection } from 'geojson'
import {
  AlertTriangle, Check, Layers, LoaderCircle, LocateFixed, Minus, Plus, X,
} from 'lucide-react'
import { api } from '../api/client'
import type { AssignmentRow, BasemapStyle, LayerInfo, RegionMetadata, ShelterRecord } from '../api/types'
import { useWorkspace } from '../state/workspace'
import { transformGeoJsonToGcj02, wgs84ToGcj02 } from '../utils/coordTransform'

maplibregl.setWorkerUrl('/__module_d/maplibre-worker.mjs')

type Props = {
  region: RegionMetadata
  shelters: ShelterRecord[]
  activeLayers: string[]
  onActiveLayersChange: (layers: string[]) => void
  resultRows?: AssignmentRow[]
  expandedShelterIds?: string[]
}

type StatusBucket = 'ok' | 'amber' | 'full' | 'damaged' | 'unsolved'

const SHELTER_STACK_SUFFIXES = [
  'pulse',
  'expanded-outer',
  'expanded-inner',
  'stressed-ring',
  'selected-ring',
  'circle',
] as const

const VALID_WALK_MINS = new Set([10, 15, 20, 30])

function dataAssetFor(layerId: string): string {
  return layerId === 'population_grid' ? 'population_heatmap' : layerId
}

function baseShelterRadius(capacity: number): number {
  const c = Number.isFinite(capacity) ? Math.max(10, capacity) : 100
  if (c <= 200) return 6.0 + ((c - 10) / 190) * 2.0
  if (c <= 1500) return 8.0 + ((c - 200) / 1300) * 3.0
  const clamped = Math.min(c, 8000)
  return 11.0 + ((clamped - 1500) / 6500) * 3.5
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
        { id: 'background', type: 'background', paint: { 'background-color': '#F4F2ED' } },
        { id: 'basemap-vec', type: 'raster', source: 'tdt-vec', paint: { 'raster-opacity': 0.84, 'raster-saturation': -0.85, 'raster-contrast': -0.08 } },
        { id: 'basemap-cva', type: 'raster', source: 'tdt-cva', paint: { 'raster-opacity': 0.82, 'raster-saturation': -0.85 } },
        { id: 'basemap-paper-wash', type: 'background', paint: { 'background-color': '#EFE9DC', 'background-opacity': 0.24 } },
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
        { id: 'background', type: 'background', paint: { 'background-color': '#F4F2ED' } },
        {
          id: 'basemap-arcgis-street',
          type: 'raster',
          source: 'arcgis-street',
          paint: { 'raster-opacity': 0.84, 'raster-saturation': -0.86, 'raster-contrast': -0.1 },
        },
        { id: 'basemap-paper-wash', type: 'background', paint: { 'background-color': '#EFE9DC', 'background-opacity': 0.25 } },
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
        { id: 'background', type: 'background', paint: { 'background-color': '#F4F2ED' } },
        {
          id: 'basemap-amap',
          type: 'raster',
          source: 'amap-standard',
          paint: {
            'raster-opacity': 0.84,
            'raster-saturation': -0.88,
            'raster-contrast': -0.1,
            'raster-brightness-min': 0.13,
            'raster-brightness-max': 0.96,
            'raster-hue-rotate': -6,
          },
        },
        {
          id: 'basemap-paper-wash',
          type: 'background',
          paint: { 'background-color': '#EFE9DC', 'background-opacity': 0.26 },
        },
      ],
    }
  }
  return {
    version: 8,
    sources: {},
    layers: [{ id: 'background', type: 'background', paint: { 'background-color': '#F4F2ED' } }],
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

function paintFor(layer: LayerInfo | undefined, id: string, sourceId: string) {
  if (id === 'population_heatmap') {
    return [{
      id: `${sourceId}-heat`,
      source: sourceId,
      type: 'heatmap' as const,
      paint: {
        'heatmap-weight': ['interpolate', ['linear'], ['coalesce', ['to-number', ['get', 'pop_est']], 0], 0, 0.04, 70, 0.5, 380, 1],
        'heatmap-intensity': ['interpolate', ['linear'], ['zoom'], 10, 0.8, 15, 1.4],
        'heatmap-radius': ['interpolate', ['linear'], ['zoom'], 10, 10, 15, 26],
        'heatmap-opacity': 0.48,
        'heatmap-color': [
          'interpolate', ['linear'], ['heatmap-density'],
          0, 'rgba(244, 242, 237, 0)',
          0.16, 'rgba(226, 211, 181, 0.34)',
          0.38, 'rgba(202, 175, 131, 0.48)',
          0.62, 'rgba(171, 135, 88, 0.6)',
          0.84, 'rgba(133, 97, 57, 0.7)',
          1, 'rgba(94, 65, 36, 0.78)',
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
          0, '#D7CEBC',
          25, '#BEAA88',
          75, '#9A7950',
          150, '#6B4C2B',
        ],
        'circle-opacity': 0.66,
      },
    }]
  }
  if (id === 'boundary') {
    return [
      { id: `${sourceId}-fill`, source: sourceId, type: 'fill' as const, paint: { 'fill-color': '#15171C', 'fill-opacity': 0.018 } },
      { id: `${sourceId}-line`, source: sourceId, type: 'line' as const, paint: { 'line-color': '#252932', 'line-width': 1.5, 'line-opacity': 0.72, 'line-dasharray': [5, 3] } },
    ]
  }
  if (id === 'analysis_area' || id === 'network_buffer') {
    return [
      { id: `${sourceId}-fill`, source: sourceId, type: 'fill' as const, paint: { 'fill-color': '#6E685D', 'fill-opacity': 0.02 } },
      { id: `${sourceId}-line`, source: sourceId, type: 'line' as const, paint: { 'line-color': '#7A7367', 'line-width': 1.0, 'line-opacity': 0.48, 'line-dasharray': [2, 2] } },
    ]
  }
  if (id === 'road_edges') {
    return [{
      id: `${sourceId}-line`,
      source: sourceId,
      type: 'line' as const,
      paint: {
        'line-color': '#857E72',
        'line-width': ['interpolate', ['linear'], ['zoom'], 10, 0.45, 13, 0.9, 15, 1.45],
        'line-opacity': 0.48,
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
        'circle-color': '#0F6B5A',
        'circle-opacity': 0.3,
      },
    }]
  }
  if (id.startsWith('access_gaps_')) {
    return [{
      id: `${sourceId}-pts`,
      source: sourceId,
      type: 'circle' as const,
      paint: {
        'circle-radius': ['interpolate', ['linear'], ['zoom'], 10, 1.35, 13, 2.25, 15, 3.5],
        'circle-color': '#3E547A',
        'circle-opacity': 0.48,
      },
    }]
  }
  if (layer?.geometry_type?.toLowerCase().includes('polygon')) {
    return [
      { id: `${sourceId}-fill`, source: sourceId, type: 'fill' as const, paint: { 'fill-color': '#6E685D', 'fill-opacity': 0.08 } },
      { id: `${sourceId}-line`, source: sourceId, type: 'line' as const, paint: { 'line-color': '#57524A', 'line-width': 1.1, 'line-opacity': 0.5 } },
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
          'circle-color': 'rgba(217, 71, 43, 0.14)',
          'circle-opacity': 0.85,
          'circle-stroke-color': '#D9472B',
          'circle-stroke-width': 3.5,
          'circle-stroke-opacity': 0.36,
        },
      },
      {
        id: `${sourceId}-expanded-outer`,
        source: sourceId,
        type: 'circle' as const,
        filter: ['==', ['get', '__is_expanded'], true],
        paint: {
          'circle-radius': ['get', '__exp_outer_r'],
          'circle-color': 'rgba(250, 248, 244, 0.88)',
          'circle-stroke-color': '#0F6B5A',
          'circle-stroke-width': 1.4,
          'circle-stroke-opacity': 0.88,
        },
      },
      {
        id: `${sourceId}-expanded-inner`,
        source: sourceId,
        type: 'circle' as const,
        filter: ['==', ['get', '__is_expanded'], true],
        paint: {
          'circle-radius': ['get', '__exp_inner_r'],
          'circle-color': 'rgba(15, 107, 90, 0.14)',
          'circle-stroke-color': '#0F6B5A',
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
          'circle-color': 'rgba(250, 248, 244, 0.82)',
          'circle-stroke-color': '#D9472B',
          'circle-stroke-width': 2.0,
        },
      },
      {
        id: `${sourceId}-selected-ring`,
        source: sourceId,
        type: 'circle' as const,
        filter: ['==', ['get', '__is_selected'], true],
        paint: {
          'circle-radius': ['get', '__sel_r'],
          'circle-color': 'rgba(21, 23, 28, 0.05)',
          'circle-stroke-color': '#15171C',
          'circle-stroke-width': 2.2,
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
            'damaged', '#D9472B',
            'full', '#3A3F4A',
            'amber', '#C28222',
            'ok', '#0F6B5A',
            '#7A808D',
          ],
          'circle-stroke-color': '#FAF8F4',
          'circle-stroke-width': 2.1,
          'circle-opacity': 0.97,
        },
      },
    ]
  }
  return [{
    id: `${sourceId}-circle`,
    source: sourceId,
    type: 'circle' as const,
    paint: { 'circle-radius': 2.5, 'circle-color': '#57524A', 'circle-opacity': 0.6 },
  }]
}

function enrichShelterFeatures(
  sourceData: FeatureCollection,
  resultByShelterId: Map<string, AssignmentRow>,
  selectedShelterId: string | null,
  stressedSet: Set<string>,
  expandedSet: Set<string>,
  visibleBuckets: Set<StatusBucket>,
): FeatureCollection {
  return {
    ...sourceData,
    features: sourceData.features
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
        const r = baseShelterRadius(capRaw)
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
        const selOffset = isExpanded ? 10.8 : isStressed ? 7.6 : 4.6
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
            __stress_r: r + 4.2,
            __pulse_r: r + 6.4,
            __exp_inner_r: r + 3.8,
            __exp_outer_r: r + 7.4,
            __sel_r: r + selOffset,
          },
        }
      })
      .filter((feature) => {
        const b = feature.properties.__status_bucket as StatusBucket
        return b === 'unsolved' ? visibleBuckets.has('ok') : visibleBuckets.has(b)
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
  const [heatmapOpacity, setHeatmapOpacity] = useState(0.48)
  const [hiddenBuckets, setHiddenBuckets] = useState<Set<StatusBucket>>(() => new Set())
  const fittedRegionRef = useRef<string | null>(null)

  const visibleBucketSet = useMemo(() => {
    const next = new Set<StatusBucket>(['ok', 'amber', 'full', 'damaged'])
    hiddenBuckets.forEach((b) => next.delete(b))
    return next
  }, [hiddenBuckets])

  const toggleBucket = (bucket: 'ok' | 'amber' | 'full' | 'damaged') => {
    setHiddenBuckets((prev) => {
      const next = new Set(prev)
      if (next.has(bucket)) next.delete(bucket)
      else if (next.size < 3) next.add(bucket)
      return next
    })
  }

  const basemapStyle = useWorkspace((s) => s.basemapStyle)
  const setBasemapStyle = useWorkspace((s) => s.setBasemapStyle)
  const tiandituToken = useWorkspace((s) => s.tiandituToken)
  const selectedShelterId = useWorkspace((s) => s.selectedShelterId)
  const setSelectedShelterId = useWorkspace((s) => s.setSelectedShelterId)
  const flyToTarget = useWorkspace((s) => s.flyToTarget)
  const stressedShelterIds = useWorkspace((s) => s.stressedShelterIds)
  const toggleStressedShelter = useWorkspace((s) => s.toggleStressedShelter)
  const rawWalkMin = useWorkspace((s) => s.walkMin ?? 15)
  const walkMin = VALID_WALK_MINS.has(rawWalkMin) ? rawWalkMin : 15

  const layers = useMemo(() => region.layers.filter((layer) => layer.available), [region.layers])
  const availableLayerIds = useMemo(() => new Set(layers.map((l) => l.layer_id)), [layers])
  const resultByShelterId = useMemo(() => new Map(resultRows.map((row) => [row.shelter_id, row])), [resultRows])
  const shelterById = useMemo(() => new Map(shelters.map((s) => [s.shelter_id, s])), [shelters])
  const expandedSet = useMemo(() => new Set(expandedShelterIds), [expandedShelterIds])
  const stressedSet = useMemo(() => new Set(stressedShelterIds), [stressedShelterIds])

  const coverageLayerId = `coverage_${walkMin}min`
  const gapsLayerId = `access_gaps_${walkMin}min`

  // Keep active coverage / blind-spot layers synced whenever walkMin changes in workspace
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

  // Close layer panel on Escape
  useEffect(() => {
    if (!layerPanelOpen) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setLayerPanelOpen(false)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [layerPanelOpen])

  const interactiveRef = useRef({
    resultByShelterId,
    selectedShelterId,
    stressedSet,
    expandedSet,
    visibleBucketSet,
    heatmapOpacity,
  })
  interactiveRef.current = {
    resultByShelterId,
    selectedShelterId,
    stressedSet,
    expandedSet,
    visibleBucketSet,
    heatmapOpacity,
  }

  const effectiveLayers = useMemo(() => {
    const out = [...activeLayers]
    if (basemapStyle === 'local_vector' && !out.includes('road_edges') && availableLayerIds.has('road_edges')) {
      out.push('road_edges')
    }
    return out
  }, [activeLayers, availableLayerIds, basemapStyle])

  // Reset cached region layers on region change
  useEffect(() => {
    setLayerData({})
    setLoadedRegionId(region.region_id)
    setLoadErrors({})
    setLoadingAssets([])
    setHiddenBuckets(new Set())
    fittedRegionRef.current = null
    if (container.current) delete container.current.dataset.didFit
  }, [region.region_id])

  // Initialize MapLibre once
  useEffect(() => {
    if (!container.current || mapRef.current) return
    const map = new maplibregl.Map({
      container: container.current,
      style: buildBasemapStyle(basemapStyle, tiandituToken),
      center: [113.38, 22.53],
      zoom: 12.6,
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
      if (now - lastHoverTs < 80) return
      lastHoverTs = now
      const bbox: [maplibregl.PointLike, maplibregl.PointLike] = [
        [event.point.x - 5, event.point.y - 5],
        [event.point.x + 5, event.point.y + 5],
      ]
      const hit = map.queryRenderedFeatures(bbox).some(
        (f) => f.layer.id.includes('shelter') && Boolean(f.properties?.shelter_id),
      )
      map.getCanvas().style.cursor = hit ? 'pointer' : ''
    })
    map.on('click', (event) => {
      const bbox: [maplibregl.PointLike, maplibregl.PointLike] = [
        [event.point.x - 5, event.point.y - 5],
        [event.point.x + 5, event.point.y + 5],
      ]
      const features = map.queryRenderedFeatures(bbox)
      const feature = features.find((item) => item.layer.id.includes('shelter') && Boolean(item.properties?.shelter_id))
      if (!feature?.properties?.shelter_id) {
        setSelectedShelterId(null)
        return
      }
      setSelectedShelterId(String(feature.properties.shelter_id))
    })
    return () => {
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

  // Smooth flyTo when triggered from panel or drawers
  useEffect(() => {
    const map = mapRef.current
    if (!map || !mapReady || !flyToTarget) return
    const [tx, ty] = basemapStyle === 'amap_light'
      ? wgs84ToGcj02(flyToTarget.lon, flyToTarget.lat)
      : [flyToTarget.lon, flyToTarget.lat]
    map.flyTo({
      center: [tx, ty],
      zoom: Math.max(map.getZoom(), flyToTarget.zoom ?? 14.5),
      duration: 650,
      essential: true,
    })
  }, [basemapStyle, flyToTarget, mapReady])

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
                        : 4
      return rank(a) - rank(b)
    })

    let bounds: [[number, number], [number, number]] | null = null
    for (const id of order) {
      const assetId = dataAssetFor(id)
      const sourceData = loadedRegionId === region.region_id ? projectedLayerData[assetId] : undefined
      if (!sourceData) continue
      const sourceId = `sp-source-${id}`
      const isShelterLayer = id === 'shelter_capacity' || id === 'shelters'
      if (!map.getSource(sourceId)) {
        const data = isShelterLayer
          ? enrichShelterFeatures(
            sourceData,
            interactiveRef.current.resultByShelterId,
            interactiveRef.current.selectedShelterId,
            interactiveRef.current.stressedSet,
            interactiveRef.current.expandedSet,
            interactiveRef.current.visibleBucketSet,
          )
          : sourceData
        map.addSource(sourceId, { type: 'geojson', data })
        const descriptor = layers.find((item) => item.layer_id === assetId)
        paintFor(descriptor, id, sourceId).forEach((layer) => {
          const spec = { ...layer, id: `sp-layer-${layer.id}` } as maplibregl.LayerSpecification
          if (id === 'population_heatmap' && spec.type === 'heatmap' && spec.paint) {
            spec.paint['heatmap-opacity'] = interactiveRef.current.heatmapOpacity
          }
          map.addLayer(spec)
        })
      }

      if (id === 'shelter_capacity' || (id === 'boundary' && !bounds)) {
        const nextBounds = featureBounds(sourceData)
        if (nextBounds) bounds = nextBounds
      }
    }

    // Keep all shelter marker rings & circles cleanly above newly toggled thematic layers
    for (const shelterKey of ['shelter_capacity', 'shelters']) {
      for (const suffix of SHELTER_STACK_SUFFIXES) {
        const lid = `sp-layer-sp-source-${shelterKey}-${suffix}`
        if (map.getLayer(lid)) map.moveLayer(lid)
      }
    }

    if (bounds && fittedRegionRef.current !== region.region_id) {
      map.fitBounds(bounds, { padding: { top: 82, bottom: 72, left: 60, right: 60 }, maxZoom: 13.4, duration: 550 })
      fittedRegionRef.current = region.region_id
      map.getContainer().dataset.didFit = 'yes'
    }
  }, [effectiveLayers, layers, loadedRegionId, mapReady, projectedLayerData, region.region_id, styleRevision])

  // Effect B: In-place shelter GeoJSON data update on selection/stress/optimization/result/filter changes (0 flicker!)
  useEffect(() => {
    const map = mapRef.current
    if (!map || !mapReady || !styleReadyRef.current) return
    const raw = loadedRegionId === region.region_id ? projectedLayerData.shelter_capacity : undefined
    const src = map.getSource('sp-source-shelter_capacity') as GeoJSONSource | undefined
    if (!raw || !src) return
    src.setData(enrichShelterFeatures(raw, resultByShelterId, selectedShelterId, stressedSet, expandedSet, visibleBucketSet))
  }, [expandedSet, loadedRegionId, mapReady, projectedLayerData.shelter_capacity, region.region_id, resultByShelterId, selectedShelterId, stressedSet, styleRevision, visibleBucketSet])

  // Effect C: Live 60fps heatmap opacity adjustment
  useEffect(() => {
    const map = mapRef.current
    const layerId = 'sp-layer-sp-source-population_heatmap-heat'
    if (!map || !mapReady || !styleReadyRef.current || !map.getLayer(layerId)) return
    map.setPaintProperty(layerId, 'heatmap-opacity', heatmapOpacity)
  }, [heatmapOpacity, mapReady, styleRevision])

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
      const phase = (Math.sin(now / 520) + 1) * 0.5 // 0..1 calm ~3.3s cycle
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

  const heatmapOn = activeLayers.includes('population_heatmap')
  const popGridOn = activeLayers.includes('population_grid')
  const coverageOn = activeLayers.some((id) => id.startsWith('coverage_'))
  const gapsOn = activeLayers.some((id) => id.startsWith('access_gaps_'))
  const roadsOn = effectiveLayers.includes('road_edges')

  const activeOverlayCount = [heatmapOn, popGridOn, coverageOn, gapsOn, roadsOn, boundaryOn].filter(Boolean).length

  const zoom = (delta: number) => mapRef.current?.easeTo({ zoom: mapRef.current.getZoom() + delta, duration: 180 })
  const focusRegion = () => {
    const data = projectedLayerData.shelter_capacity ?? projectedLayerData.boundary
    const bounds = data ? featureBounds(data) : null
    if (bounds) mapRef.current?.fitBounds(bounds, { padding: { top: 68, bottom: 72, left: 60, right: 60 }, maxZoom: 13.4, duration: 500 })
  }

  const selectedShelter = selectedShelterId ? shelterById.get(selectedShelterId) : null
  const selectedResult = selectedShelterId ? resultByShelterId.get(selectedShelterId) : undefined
  const isStressed = selectedShelter ? stressedSet.has(selectedShelter.shelter_id) : false
  const isExpanded = selectedShelter ? expandedSet.has(selectedShelter.shelter_id) : false

  const selectedUtilPct = selectedResult && typeof selectedResult.utilization === 'number'
    ? selectedResult.utilization * 100
    : null
  const selectedLoadPersons = selectedResult && typeof selectedResult.load_persons === 'number'
    ? Math.round(selectedResult.load_persons)
    : null
  const selectedEffectiveCap = selectedResult && typeof selectedResult.capacity_persons === 'number' && selectedResult.capacity_persons > 0
    ? Math.round(selectedResult.capacity_persons)
    : selectedShelter?.capacity ?? 0

  const shelterStatus = isStressed
    ? { tone: 'danger' as const, label: '受灾停用' }
    : isExpanded
      ? { tone: 'pine' as const, label: selectedUtilPct !== null ? `恢复扩容点 · ${selectedUtilPct.toFixed(0)}%` : '恢复方案扩容点' }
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

  const anyLoading = loadingAssets.length > 0

  return (
    <section className="map-stage mp-stage" aria-label={`${region.town} 空间决策地图`}>
      <div className="map-canvas" ref={container} />

      {!mapReady && (
        <div className="mp-status-banner" role="status">
          <LoaderCircle size={14} className="spin" />
          <span>正在载入空间沙盘…</span>
        </div>
      )}

      {tileFallbackNotice && (
        <div className="mp-status-banner is-notice" role="status">
          <span>在线瓦片受限，已切换至纸质矢量路网底图</span>
          <button type="button" onClick={() => setTileFallbackNotice(false)} aria-label="关闭提示"><X size={13} /></button>
        </div>
      )}

      {/* Top-right editorial zoom & extent stack */}
      <div className="map-top-right mp-top-right">
        <div className="mp-zoom-rail" role="group" aria-label="地图视角控制">
          <button type="button" title="放大" aria-label="放大" onClick={() => zoom(1)}><Plus size={15} /></button>
          <button type="button" title="缩小" aria-label="缩小" onClick={() => zoom(-1)}><Minus size={15} /></button>
          <button type="button" title="回到全区视野" aria-label="回到全区视野" onClick={focusRegion}><LocateFixed size={14} /></button>
        </div>
      </div>

      {/* Top-left editorial shelter briefing card */}
      {selectedShelter && (
        <aside className={`mp-shelter-card tone-${shelterStatus.tone}`} role="dialog" aria-label="避难场所详情">
          <div className="mp-sc-topline">
            <span className={`mp-sc-badge tone-${shelterStatus.tone}`}>
              <i className={isExpanded && !isStressed ? 'is-double' : ''} />
              {shelterStatus.label}
            </span>
            <div className="mp-sc-top-right">
              {selectedShelter.community && <span className="mp-sc-comm">{selectedShelter.community}</span>}
              <button
                type="button"
                className="mp-icon-close"
                onClick={() => setSelectedShelterId(null)}
                aria-label="关闭场所卡片"
              >
                <X size={14} />
              </button>
            </div>
          </div>

          <div className="mp-sc-header">
            <strong>{selectedShelter.name}</strong>
            <small>{selectedShelter.address || `${region.town}应急避护点`}</small>
          </div>

          <div className={`mp-sc-ledger ${selectedShelter.area_sqm ? 'cols-3' : 'cols-2'}`}>
            <div>
              <span>有效容量</span>
              <b>
                <span className="num">{selectedEffectiveCap.toLocaleString('zh-CN')}</span>
                <small>人</small>
              </b>
            </div>
            <div>
              <span>当前安置</span>
              <b>
                {isStressed ? (
                  <>
                    <span className="num">0</span>
                    <small>停用</small>
                  </>
                ) : selectedLoadPersons !== null ? (
                  <>
                    <span className="num">{selectedLoadPersons.toLocaleString('zh-CN')}</span>
                    <small>人</small>
                  </>
                ) : (
                  <small className="is-muted">待评估</small>
                )}
              </b>
            </div>
            {selectedShelter.area_sqm ? (
              <div>
                <span>场地面积</span>
                <b>
                  <span className="num">{Math.round(selectedShelter.area_sqm).toLocaleString('zh-CN')}</span>
                  <small>㎡</small>
                </b>
              </div>
            ) : null}
          </div>

          <div className="mp-sc-load">
            <div className="mp-sc-load-head">
              <span>承载负荷率</span>
              {isStressed ? (
                <em className="tone-danger">
                  {selectedLoadPersons !== null && selectedLoadPersons > 0
                    ? `受灾停用 · 原承载 ${selectedLoadPersons.toLocaleString('zh-CN')} 人`
                    : '受灾停用 · 容量置零'}
                </em>
              ) : selectedUtilPct !== null ? (
                <b className="num">{selectedUtilPct.toFixed(0)}%</b>
              ) : (
                <em className="tone-muted">运行评估后生成</em>
              )}
            </div>
            <div className="mp-sc-track" aria-hidden="true">
              <div
                className={`mp-sc-fill tone-${shelterStatus.tone}`}
                style={{
                  width: isStressed
                    ? '100%'
                    : selectedUtilPct !== null
                      ? `${Math.min(100, Math.max(2, selectedUtilPct))}%`
                      : '0%',
                }}
              />
            </div>
          </div>

          <button
            type="button"
            className={`mp-sc-action ${isStressed ? 'is-active' : ''}`}
            onClick={() => toggleStressedShelter(selectedShelter.shelter_id)}
          >
            <AlertTriangle size={13} />
            <span>{isStressed ? '取消受灾停用' : '设为受灾停用'}</span>
          </button>
        </aside>
      )}

      {/* Bottom-left grouped layer popover + single slim hairline legend strip */}
      <div className="map-bottom-left mp-bottom-left">
        {layerPanelOpen && (
          <div className="mp-layer-panel" role="dialog" aria-label="空间图层控制">
            <div className="mp-lp-head">
              <div>
                <span className="mp-overline">MAP LAYERS</span>
                <strong>空间图层与底图要素</strong>
              </div>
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
              {/* Group 1: Population */}
              {availableLayerIds.has('population_heatmap') && (
                <div className="mp-lp-group">
                  <div className="mp-lp-group-title">
                    <span>人口分布</span>
                    <small>WorldPop 100m</small>
                  </div>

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
                      <small>连续密度场（暖沙—赭石色阶）</small>
                    </span>
                    <span className={`mp-check ${heatmapOn ? 'is-on' : ''}`}>
                      {heatmapOn && <Check size={11} strokeWidth={2.6} />}
                    </span>
                  </button>

                  <div className={`mp-opacity-row ${!heatmapOn ? 'is-dim' : ''}`}>
                    <span>热力不透明度</span>
                    <input
                      type="range"
                      min={0.1}
                      max={0.9}
                      step={0.04}
                      value={heatmapOpacity}
                      onChange={(e) => {
                        const val = Number(e.target.value)
                        setHeatmapOpacity(val)
                        if (!heatmapOn && val > 0.1) toggleExactLayer('population_heatmap')
                      }}
                      aria-label="人口热力不透明度"
                    />
                    <b className="num">{Math.round((heatmapOn ? heatmapOpacity : 0) * 100)}%</b>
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
                      <small>100m 需求单元质心点阵</small>
                    </span>
                    <span className={`mp-check ${popGridOn ? 'is-on' : ''}`}>
                      {popGridOn && <Check size={11} strokeWidth={2.6} />}
                    </span>
                  </button>
                </div>
              )}

              {/* Group 2: Accessibility */}
              {(availableLayerIds.has(coverageLayerId) || availableLayerIds.has(gapsLayerId)) && (
                <div className="mp-lp-group">
                  <div className="mp-lp-group-title">
                    <span>可达性分析</span>
                    <small className="mp-walk-sync">联动阈值 <b className="num">{walkMin}</b> 分钟</small>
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
                        <small><span className="num">{walkMin}</span> 分钟路网可达需求单元</small>
                      </span>
                      <span className={`mp-check ${coverageOn ? 'is-on' : ''}`}>
                        {coverageOn && <Check size={11} strokeWidth={2.6} />}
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
                        <small>超出 <span className="num">{walkMin}</span> 分钟潜在服务缺口</small>
                      </span>
                      <span className={`mp-check ${gapsOn ? 'is-on' : ''}`}>
                        {gapsOn && <Check size={11} strokeWidth={2.6} />}
                      </span>
                    </button>
                  )}
                </div>
              )}

              {/* Group 3: Base elements */}
              <div className="mp-lp-group">
                <div className="mp-lp-group-title">
                  <span>底图要素</span>
                  <small>OSM · 空间边界</small>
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
                      <small>{basemapStyle === 'local_vector' ? '矢量底图模式常驻开启' : '真实步行街道拓扑边'}</small>
                    </span>
                    <span className={`mp-check ${roadsOn ? 'is-on' : ''}`}>
                      {roadsOn && <Check size={11} strokeWidth={2.6} />}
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
                      <small>核心评估区与外扩缓冲范围</small>
                    </span>
                    <span className={`mp-check ${boundaryOn ? 'is-on' : ''}`}>
                      {boundaryOn && <Check size={11} strokeWidth={2.6} />}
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
                  高德浅灰纸图
                </button>
                <button
                  type="button"
                  className={basemapStyle === 'local_vector' ? 'active' : ''}
                  onClick={() => setBasemapStyle('local_vector')}
                >
                  纯路网沙盘
                </button>
              </div>
            </div>
          </div>
        )}

        {/* Single slim hairline legend strip */}
        <div className="mp-legend-strip">
          <button
            type="button"
            className={`mp-layer-trigger ${layerPanelOpen ? 'is-open' : ''}`}
            onClick={() => setLayerPanelOpen((v) => !v)}
            aria-expanded={layerPanelOpen}
          >
            <Layers size={13} />
            <span>图层</span>
            <b className="num">{activeOverlayCount}</b>
          </button>

          <span className="mp-hairline-sep" aria-hidden="true" />

          {resultRows.length === 0 ? (
            <div className="mp-legend-summary" aria-label="避难场所概览">
              <span className="mp-lg-item">
                <i className="mp-dot is-unsolved" />
                <span>场所 <b className="num">{shelters.length}</b></span>
              </span>
              {stressedShelterIds.length > 0 && (
                <span className="mp-lg-item is-danger-txt">
                  <i className="mp-dot is-stressed-ring" />
                  <span>受灾停用 <b className="num">{stressedShelterIds.length}</b></span>
                </span>
              )}
            </div>
          ) : (
            <div className="mp-legend-buckets" role="group" aria-label="场所承载状态图例">
              <button
                type="button"
                className={`mp-bucket-btn ${!visibleBucketSet.has('ok') ? 'is-muted' : ''}`}
                onClick={() => toggleBucket('ok')}
                title="点击筛选余量充裕场所 (<50%)"
              >
                <i className="mp-dot is-pine" />
                <span>余量 <b className="num">{bucketCounts.ok}</b></span>
              </button>
              <button
                type="button"
                className={`mp-bucket-btn ${!visibleBucketSet.has('amber') ? 'is-muted' : ''}`}
                onClick={() => toggleBucket('amber')}
                title="点击筛选负载紧张场所 (50%–99%)"
              >
                <i className="mp-dot is-ochre" />
                <span>紧张 <b className="num">{bucketCounts.amber}</b></span>
              </button>
              <button
                type="button"
                className={`mp-bucket-btn ${!visibleBucketSet.has('full') ? 'is-muted' : ''}`}
                onClick={() => toggleBucket('full')}
                title="点击筛选满载场所 (100%)"
              >
                <i className="mp-dot is-full" />
                <span>满载 <b className="num">{bucketCounts.full}</b></span>
              </button>
              <button
                type="button"
                className={`mp-bucket-btn ${bucketCounts.damaged > 0 ? 'is-danger-txt' : 'is-zero'} ${!visibleBucketSet.has('damaged') ? 'is-muted' : ''}`}
                onClick={() => toggleBucket('damaged')}
                title="点击筛选受灾停用场所"
              >
                <i className="mp-dot is-stressed-ring" />
                <span>受灾停用 <b className="num">{bucketCounts.damaged}</b></span>
              </button>
              <span
                className={`mp-lg-item ${expandedShelterIds.length > 0 ? 'is-pine-txt' : 'is-zero'}`}
                title="恢复方案选中扩容场所"
              >
                <i className="mp-dot is-double-pine" />
                <span>扩容 <b className="num">{expandedShelterIds.length}</b></span>
              </span>
            </div>
          )}

          <span className="mp-hairline-sep" aria-hidden="true" />

          <span className="mp-walk-caption" title="当前步行可达时间阈值">
            步行 <b className="num">{walkMin}</b> 分钟
          </span>

          {anyLoading && <LoaderCircle size={12} className="spin mp-inline-spin" aria-label="正在加载图层" />}
        </div>
      </div>
    </section>
  )
}
