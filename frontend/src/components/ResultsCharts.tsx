import { type ReactNode, useCallback, useEffect, useMemo, useRef } from 'react'
import ReactECharts from 'echarts-for-react'
import {
  ArrowLeft,
  ArrowUpRight,
  Compass,
  Layers,
  MapPin,
  Play,
  ShieldCheck,
  TrendingUp,
  Undo2,
} from 'lucide-react'
import type {
  AssignmentRow,
  CoverageStat,
  FacilityMode,
  GreenfieldSummary,
  ProposedShelterSite,
  RegionMetadata,
  ResultLayer,
  ShelterRecord,
  TurnEnvelope,
} from '../api/types'
import { intFmt, num, pct } from '../utils/plan'

/* ==================== Design Tokens (1:1 match with --dx-* visionOS glass) ==================== */
const UI_FONT = "-apple-system, BlinkMacSystemFont, 'SF Pro Text', 'PingFang SC', 'HarmonyOS Sans SC', 'Microsoft YaHei UI', sans-serif"
const NUM_FONT = "'Bahnschrift', 'DIN Alternate', 'SF Pro Display', 'Segoe UI', sans-serif"

const INK = '#111827'
const INK_2 = '#334155'
const INK_3 = '#5A6474'
const PINE = '#0E7A65'
const PINE_LIGHT = '#16A085'
const PINE_DEEP = '#0A5E4D'
const VERMILION = '#D9472B'
const BLUE = '#2F6BFF'
const BLUE_LIGHT = '#5B8CFF'
const VPERM = '#6D28D9'
const VPERM_LIGHT = '#A78BFA'
const VPERM_DEEP = '#5B21B6'
const VTEMP = '#0284C7'
const VTEMP_LIGHT = '#38BDF8'
const VTEMP_DEEP = '#0369A1'
const SLATE_FULL = '#3A3F4A'
const SLATE_MID = '#64748B'
const SLATE_LIGHT = '#94A3B8'
const SLATE_TRACK = '#CBD5E1'
const OCHRE = '#C28222'
const TEAL = '#0D9488'
const HAIRLINE = 'rgba(15, 23, 42, 0.14)'
const GRIDLINE = 'rgba(15, 23, 42, 0.065)'

const TOOLTIP_CHROME = {
  backgroundColor: 'rgba(255, 255, 255, 0.96)',
  borderColor: HAIRLINE,
  borderWidth: 1,
  padding: [9, 12],
  extraCssText: 'box-shadow:0 10px 28px rgba(15,23,42,0.13);border-radius:12px;backdrop-filter:blur(12px);',
  textStyle: { color: INK, fontSize: 12, fontFamily: UI_FONT, lineHeight: 19 },
} as const

const dec1Fmt = new Intl.NumberFormat('zh-CN', {
  minimumFractionDigits: 1,
  maximumFractionDigits: 1,
})

/* ==================== Exported Types ==================== */
export type RegionalBaselineDashboardProps = {
  region: RegionMetadata
  shelters: ShelterRecord[]
  walkMin: number
  demandRatio: number
  onStartRecovery?: () => void
  onGoPlan?: () => void
  onLocateShelter?: (s: ShelterRecord) => void
}

export type DiagnosticVisualDashboardProps = {
  turn: TurnEnvelope
  isStress: boolean
  shelters: ShelterRecord[]
  layers?: ResultLayer[]
  conditionsLabel: string
  onOpenEvidence: (rid: string | null) => void
  onStartRecovery?: () => void
  onGoPlan?: () => void
  onLocateShelter?: (s: ShelterRecord) => void
  headerExtra?: ReactNode
  onRollbackStage?: () => void
}

export type StrategyOptionCost = {
  optionId?: string
  name: string
  cost: number
  gain: number
  tierLabel?: string | null
}

export type StrategyMechanismChartProps = {
  mipGain: number
  greedyGain: number
  greedyAvailable?: boolean
  budget: number | null
  mipCost: number | null
  greedyCost: number | null
  mipSelectedNames: string[]
  greedySelectedNames: string[]
  mipOptionCosts?: StrategyOptionCost[]
  greedyOptionCosts?: StrategyOptionCost[]
  mipWalkMin?: number | null
  greedyWalkMin?: number | null
}

export type ShelterSystemStructureChartProps = {
  baselineServed: number
  damagedServed: number
  recoveredServed: number
  recoveryRatio?: number | null
  layers?: ResultLayer[]
  shelters: ShelterRecord[]
  damagedIds: string[]
  expandedIds: string[]
  onLocateShelter?: (id: string) => void
}

export type ExpansionLeapItem = {
  optionId?: string
  id: string
  name: string
  baseCap: number
  addedCap: number
  cost: number
  tier?: 1 | 2
  tierLabel?: string | null
  policy?: 'standalone' | 'stackable' | 'exclusive_group'
  shelter?: ShelterRecord
}

export type ExpansionLeapChartProps = {
  selected: ExpansionLeapItem[]
  unselectedCandidates?: ExpansionLeapItem[]
  totalCost: number | null
  budget: number | null
  onLocateShelter: (id: string) => void
}

export type GreenfieldPlanDashboardProps = {
  region: RegionMetadata
  turn: TurnEnvelope
  greenfield: GreenfieldSummary
  conditionsLabel: string
  onOpenEvidence: (rid: string | null) => void
  onGoPlan?: () => void
  onLocateSite?: (site: ProposedShelterSite) => void
  headerExtra?: ReactNode
  onRollbackStage?: () => void
}

/* ==================== Formatting & Label Helpers ==================== */
function formatWanPeople(n: number): string {
  if (!Number.isFinite(n)) return '—'
  if (n >= 10_000) return `${dec1Fmt.format(n / 10_000)} 万`
  return intFmt.format(Math.round(n))
}

function splitPopulationDisplay(n: number): { value: string; unit: string } {
  if (!Number.isFinite(n)) return { value: '—', unit: '' }
  if (n >= 10_000) return { value: dec1Fmt.format(n / 10_000), unit: '万人' }
  return { value: intFmt.format(Math.round(n)), unit: '人' }
}

export function resolveVirtualShelterFallback(
  id: string,
): { name: string; capacity: number; facilityType: 'permanent' | 'temporary' } | null {
  const perm = id.match(/^GF_PERM_(\d+)$/i)
  if (perm) return { name: `拟建永久避难所${perm[1]}`, capacity: 5000, facilityType: 'permanent' }
  const temp = id.match(/^GF_TEMP_(\d+)$/i)
  if (temp) return { name: `拟建临时避难所${temp[1]}`, capacity: 1800, facilityType: 'temporary' }
  return null
}

export function extractProposedSitesFromLayers(layers: ResultLayer[] | undefined): ProposedShelterSite[] {
  if (!layers?.length) return []
  const layer = layers.find((l) => l.layer_id === 'proposed_shelters')
  if (!layer) return []
  const raw = Array.isArray(layer.sites) && layer.sites.length > 0
    ? layer.sites
    : Array.isArray(layer.rows)
      ? (layer.rows as unknown[])
      : []
  return raw.filter((item): item is ProposedShelterSite => Boolean(
    item
    && typeof item === 'object'
    && typeof (item as ProposedShelterSite).site_id === 'string'
    && typeof (item as ProposedShelterSite).lon === 'number'
    && typeof (item as ProposedShelterSite).lat === 'number',
  ))
}

export function mergeSheltersWithProposed(
  shelters: ShelterRecord[],
  layers?: ResultLayer[],
  fallbackSites?: ProposedShelterSite[],
  extraReferencedIds?: string[],
): ShelterRecord[] {
  const isVirtualShelterId = (id: string) => /^GF_(?:PERM|TEMP)_/i.test(id)
  const layerProposedSites = extractProposedSitesFromLayers(layers)
  const layerProposedIds = new Set(layerProposedSites.map((s) => s.site_id))

  const rowIds = new Set<string>(extraReferencedIds ?? [])
  const rowCapById = new Map<string, number>()
  let hasUtilRows = false
  if (layers?.length) {
    for (const layer of layers) {
      if (layer.layer_id === 'proposed_shelters') continue
      for (const row of layer.rows ?? []) {
        if (!row?.shelter_id) continue
        hasUtilRows = true
        rowIds.add(row.shelter_id)
        const c = num(row.capacity_persons)
        if (c !== null && c > 0 && !rowCapById.has(row.shelter_id)) {
          rowCapById.set(row.shelter_id, Math.round(c))
        }
      }
    }
  }

  const map = new Map<string, ShelterRecord>()
  for (const s of shelters) {
    // Exclude unreferenced virtual shelters from built-only stage layers (e.g. App.tsx passing allKnownShelters to plain 现状评估 or built-only 灾后恢复)
    if (isVirtualShelterId(s.shelter_id) && hasUtilRows && !rowIds.has(s.shelter_id) && !layerProposedIds.has(s.shelter_id)) {
      continue
    }
    map.set(s.shelter_id, s)
  }

  const upsertProposedSite = (site: ProposedShelterSite) => {
    const existing = map.get(site.site_id)
    const fb = resolveVirtualShelterFallback(site.site_id)
    const isPerm = site.facility_type === 'permanent' || fb?.facilityType === 'permanent'
    const fallbackCap = fb?.capacity ?? (isPerm ? 5000 : 1800)
    const cap = Number.isFinite(site.capacity_persons) && site.capacity_persons > 0
      ? Math.round(site.capacity_persons)
      : (rowCapById.get(site.site_id) ?? fallbackCap)
    const rawName = (site.name ?? '').trim()
    const displayName = rawName && !/^(?:GF_PERM|GF_TEMP|zs)_/i.test(rawName)
      ? rawName
      : (fb?.name ?? (isPerm ? '拟建永久避难所' : '拟建临时避难所'))
    const shouldReplace = !existing
      || existing.capacity <= 0
      || /^(?:GF_PERM|GF_TEMP|zs)_/i.test(existing.name)
    if (!shouldReplace) return
    map.set(site.site_id, {
      shelter_id: site.site_id,
      name: displayName,
      address: site.nearest_community ? `${site.nearest_community}（拟建点位）` : '拟建避难所规划点位',
      community: site.nearest_community ?? '拟建规划点位',
      capacity: cap,
      area_sqm: null,
      phone: null,
      capacity_level: isPerm ? 'high' : 'medium',
      lon: site.lon,
      lat: site.lat,
    })
  }

  // 1. Always merge proposed_shelters carried directly on the active layers
  for (const site of layerProposedSites) {
    upsertProposedSite(site)
  }

  // 2. Merge fallback proposed sites (e.g. from greenfieldTurn) only when referenced by this stage's rows (or when no rows exist)
  if (fallbackSites?.length) {
    for (const site of fallbackSites) {
      if (!hasUtilRows || rowIds.has(site.site_id)) {
        upsertProposedSite(site)
      }
    }
  }

  // 3. Regex fallback for any remaining unmatched GF_PERM_xx / GF_TEMP_xx IDs
  for (const id of rowIds) {
    if (map.has(id)) continue
    const fb = resolveVirtualShelterFallback(id)
    if (!fb) continue
    map.set(id, {
      shelter_id: id,
      name: fb.name,
      address: '拟建避难所规划点位',
      community: '拟建规划点位',
      capacity: rowCapById.get(id) ?? fb.capacity,
      area_sqm: null,
      phone: null,
      capacity_level: fb.facilityType === 'permanent' ? 'high' : 'medium',
      lon: Number.NaN,
      lat: Number.NaN,
    })
  }

  return Array.from(map.values())
}

export function compactLabel(name: string, maxLen = 7): string {
  const raw = (name ?? '').trim()
  if (!raw || /^zs_[a-z0-9]+$/i.test(raw)) return '避难场所'
  const permId = raw.match(/^GF_PERM_(\d+)$/i)
  if (permId) return `拟建永${permId[1]}`
  const tempId = raw.match(/^GF_TEMP_(\d+)$/i)
  if (tempId) return `拟建临${tempId[1]}`
  const permStandalone = raw.match(/^拟建永久(?:固定)?(?:应急)?避[难护](?:场所|所|中心)?(\d+)$/)
  if (permStandalone) return `拟建永${permStandalone[1]}`
  const tempStandalone = raw.match(/^拟建临时(?:应急)?避[难护](?:场所|所|中心)?(\d+)$/)
  if (tempStandalone) return `拟建临${tempStandalone[1]}`
  if (/拟建(?:永久|临时)/.test(raw)) {
    let vClean = raw
      .replace(/^广东省/, '')
      .replace(/^中山市/, '')
      .replace(/^石岐街道|^石岐区|^东区街道|^东区|^小榄镇/, '')
      .replace(/孙中山纪念堂(?:前广场)?/, '纪念堂')
      .replace(/华侨中学初中部/, '华侨初中')
      .replace(/华侨中学高中部/, '华侨高中')
      .replace(/(?:社区|片区|周边)[·・\-]拟建永久(?:避难)?(?:场所|所|中心)?/, '·永')
      .replace(/(?:社区|片区|周边)[·・\-]拟建临时(?:避难)?(?:场所|所|中心)?/, '·临')
      .replace(/[·・\-]拟建永久(?:避难)?(?:场所|所|中心)?/, '·永')
      .replace(/[·・\-]拟建临时(?:避难)?(?:场所|所|中心)?/, '·临')
      .replace(/拟建永久(?:固定)?(?:应急)?避[难护](?:场所|所|中心)?/, '拟建永')
      .replace(/拟建临时(?:应急)?避[难护](?:场所|所|中心)?/, '拟建临')
      .replace(/(?:社区|片区|周边)(?=·)/, '')
      .replace(/^中山石岐/, '')
      .trim()
    if (vClean.length > maxLen) {
      vClean = vClean.replace(/(?:小学|中学|学校)(?=·[永临])/, '')
    }
    if (vClean.length > maxLen) {
      const suf = vClean.match(/(·[永临]\d+)$/)
      if (suf) {
        const keep = maxLen - suf[1].length
        if (keep >= 1) return `${vClean.slice(0, keep)}${suf[1]}`
        return suf[1].slice(1)
      }
      return `${vClean.slice(0, maxLen - 1)}…`
    }
    return vClean || raw
  }
  const cleaned = raw
    .replace(/^广东省/, '')
    .replace(/^中山市/, '')
    .replace(/^石岐街道|^石岐区|^东区街道|^东区|^小榄镇/, '')
    .replace(/(?:室内)?应急避[难护](?:场所|中心)$|避护中心$/, '')
    .replace(/华侨中学初中部/, '华侨初中')
    .replace(/华侨中学高中部/, '华侨高中')
    .replace(/孙中山纪念堂前广场/, '纪念堂广场')
    .replace(/^石岐(第一城小学|张溪郑二小学|厚兴郑伟权学校)/, '$1')
    .replace(/^中山石岐/, '')
    .trim()
  const base = cleaned || raw
  return base.length > maxLen ? `${base.slice(0, maxLen - 1)}…` : base
}

export function compactSiteLabel(name: string, maxLen = 8): string {
  const raw = (name ?? '').trim()
  if (!raw || /^(?:zs|gf|site|temp|perm|new)_[a-z0-9_-]+$/i.test(raw)) return '拟建场所'
  let cleaned = raw
    .replace(/^广东省/, '')
    .replace(/^中山市/, '')
    .replace(/^石岐街道|^石岐区|^东区街道|^东区|^小榄镇/, '')
    .replace(/孙中山纪念堂(?:前广场)?/, '纪念堂')
    .replace(/华侨中学初中部/, '华侨初中')
    .replace(/华侨中学高中部/, '华侨高中')
    .replace(/(?:社区|片区|周边)[·・\-]拟建永久(?:避难)?所?/, '·永')
    .replace(/(?:社区|片区|周边)[·・\-]拟建临时(?:避难)?所?/, '·临')
    .replace(/[·・\-]拟建永久(?:避难)?所?/, '·永')
    .replace(/[·・\-]拟建临时(?:避难)?所?/, '·临')
    .replace(/拟建永久(?:固定)?(?:应急)?避[难护](?:场所|所|中心)?/, '永久')
    .replace(/拟建临时(?:应急)?避[难护](?:场所|所|中心)?/, '临时')
    .replace(/(?:社区|片区|周边)(?=·)/, '')
    .trim()
  if (cleaned.length > maxLen) {
    cleaned = cleaned.replace(/(?:小学|中学|学校)(?=·[永临])/, '')
  }
  const base = cleaned || raw
  return base.length > maxLen ? `${base.slice(0, maxLen - 1)}…` : base
}

function formatCostUnits(n: number): string {
  if (!Number.isFinite(n)) return '—'
  return Math.abs(n - Math.round(n)) < 0.05 ? intFmt.format(Math.round(n)) : dec1Fmt.format(n)
}

function formatAxisPeople(v: number): string {
  if (!Number.isFinite(v) || v === 0) return '0'
  if (v >= 10_000) {
    const w = v / 10_000
    return `${Math.abs(w - Math.round(w)) < 0.05 ? Math.round(w) : dec1Fmt.format(w)}万`
  }
  if (v >= 1_000) return `${Math.round(v / 1_000)}k`
  return String(Math.round(v))
}

function formatFacilityModeBadge(mode: FacilityMode): { label: string; className: string } {
  if (mode === 'temporary') return { label: '仅临时避难所', className: 'vz-pill-cyan' }
  if (mode === 'permanent') return { label: '仅永久避难所', className: 'vz-pill-vperm' }
  return { label: '智能混合 · 省资源', className: 'tone-pine' }
}

function niceAxisMax(rawMax: number, splits = 3): { max: number; interval: number } {
  const target = Math.max(rawMax * 1.08, splits)
  const roughStep = target / splits
  const mag = Math.pow(10, Math.floor(Math.log10(roughStep)))
  const norm = roughStep / mag
  const niceNorm = norm <= 1 ? 1 : norm <= 1.5 ? 1.5 : norm <= 2 ? 2 : norm <= 2.5 ? 2.5 : norm <= 3 ? 3 : norm <= 4 ? 4 : norm <= 5 ? 5 : norm <= 6 ? 6 : norm <= 8 ? 8 : 10
  const interval = niceNorm * mag
  return { max: interval * splits, interval }
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

type ShelterTier = 'large' | 'medium' | 'small'

function classifyTier(capacity: number): ShelterTier {
  if (capacity >= 2000) return 'large'
  if (capacity >= 500) return 'medium'
  return 'small'
}

type UtilBucket = 'expanded' | 'full' | 'high' | 'spare' | 'disabled'

function pickUtilizationRows(layers: ResultLayer[] | undefined, preferredOrder: string[]): AssignmentRow[] {
  if (!layers?.length) return []
  for (const id of preferredOrder) {
    const found = layers.find((l) => l.layer_id === id && l.rows && l.rows.length > 0)
    if (found?.rows) return found.rows
  }
  const fallback = layers.find((l) => l.rows && l.rows.length > 0)
  return fallback?.rows ?? []
}

/* ==================== Responsive ECharts Wrapper ==================== */
type EChartInstance = {
  resize: (opts?: { width?: number | 'auto'; height?: number | 'auto' }) => void
  getZr?: () => { refresh?: () => void }
}

function ResponsiveEChart({
  option,
  height,
  className,
  onClick,
}: {
  option: Record<string, unknown>
  height: number | string
  className?: string
  onClick?: (params: Record<string, unknown>) => void
}) {
  const hostRef = useRef<HTMLDivElement | null>(null)
  const instRef = useRef<EChartInstance | null>(null)
  const onClickRef = useRef(onClick)
  onClickRef.current = onClick

  const onEvents = useMemo(
    () => (onClick
      ? {
          click: (params: Record<string, unknown>) => {
            onClickRef.current?.(params)
          },
        }
      : undefined),
    // Depend only on boolean presence so echarts-for-react never churns bindings
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [Boolean(onClick)],
  )

  useEffect(() => {
    const el = hostRef.current
    if (!el) return
    let rafId = 0
    let timerId = 0
    const flushResize = () => {
      try {
        const w = el.clientWidth
        const h = el.clientHeight
        if (w > 0 && h > 0) {
          instRef.current?.resize({ width: w, height: h })
        } else {
          instRef.current?.resize({ width: 'auto', height: 'auto' })
        }
      } catch {
        // ignore disposed chart during unmount
      }
    }
    const scheduleResize = () => {
      if (rafId) window.cancelAnimationFrame(rafId)
      if (timerId) window.clearTimeout(timerId)
      rafId = window.requestAnimationFrame(flushResize)
      timerId = window.setTimeout(flushResize, 150)
    }
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(scheduleResize) : null
    ro?.observe(el)
    window.addEventListener('resize', scheduleResize)
    return () => {
      if (rafId) window.cancelAnimationFrame(rafId)
      if (timerId) window.clearTimeout(timerId)
      ro?.disconnect()
      window.removeEventListener('resize', scheduleResize)
    }
  }, [])

  const handleReady = useCallback((instance: EChartInstance) => {
    instRef.current = instance
    if (typeof window !== 'undefined' && window.requestAnimationFrame) {
      window.requestAnimationFrame(() => {
        try {
          const el = hostRef.current
          if (el && el.clientWidth > 0 && el.clientHeight > 0) {
            instance.resize({ width: el.clientWidth, height: el.clientHeight })
          } else {
            instance.resize({ width: 'auto', height: 'auto' })
          }
        } catch {
          // noop
        }
      })
    }
  }, [])

  return (
    <div
      ref={hostRef}
      className={`vz-chart-host ${onClick ? 'is-interactive' : ''} ${className ?? ''}`}
      style={{ height }}
    >
      <ReactECharts
        option={option}
        style={{ width: '100%', height: '100%' }}
        notMerge
        onEvents={onEvents}
        onChartReady={handleReady}
      />
    </div>
  )
}

/* ==================== 1. RegionalBaselineDashboard ==================== */
export function RegionalBaselineDashboard({
  region,
  shelters,
  walkMin,
  demandRatio,
  onStartRecovery,
  onGoPlan,
  onLocateShelter,
}: RegionalBaselineDashboardProps) {
  const sortedShelters = useMemo(
    () => [...shelters].sort((a, b) => b.capacity - a.capacity),
    [shelters],
  )

  const totalCapacity = useMemo(
    () => sortedShelters.reduce((sum, s) => sum + Math.max(0, s.capacity), 0),
    [sortedShelters],
  )

  const tierStats = useMemo(() => {
    const buckets: Record<ShelterTier, { count: number; capacity: number }> = {
      large: { count: 0, capacity: 0 },
      medium: { count: 0, capacity: 0 },
      small: { count: 0, capacity: 0 },
    }
    for (const s of sortedShelters) {
      const cap = Math.max(0, s.capacity)
      const tier = classifyTier(cap)
      buckets[tier].count += 1
      buckets[tier].capacity += cap
    }
    return buckets
  }, [sortedShelters])

  const top3Capacity = useMemo(
    () => sortedShelters.slice(0, 3).reduce((sum, s) => sum + Math.max(0, s.capacity), 0),
    [sortedShelters],
  )
  const top8 = useMemo(() => sortedShelters.slice(0, 8), [sortedShelters])
  const top8Capacity = useMemo(
    () => top8.reduce((sum, s) => sum + Math.max(0, s.capacity), 0),
    [top8],
  )
  const top3SharePct = totalCapacity > 0 ? (top3Capacity / totalCapacity) * 100 : 0
  const top8SharePct = totalCapacity > 0 ? (top8Capacity / totalCapacity) * 100 : 0
  const shelterCount = shelters.length > 0 ? shelters.length : region.shelters
  const avgCapacity = shelterCount > 0 ? Math.round(totalCapacity / shelterCount) : 0

  const coverageThresholds = useMemo<CoverageStat[]>(() => {
    const entries = Object.values(region.coverage ?? {})
      .filter((c): c is CoverageStat => Boolean(c && Number.isFinite(c.threshold_min) && Number.isFinite(c.population_share)))
      .sort((a, b) => a.threshold_min - b.threshold_min)
    return entries
  }, [region.coverage])

  const useWalkCurve = coverageThresholds.length >= 2
  const activeCoverage = useMemo(
    () => coverageThresholds.find((c) => c.threshold_min === walkMin) ?? coverageThresholds[0] ?? null,
    [coverageThresholds, walkMin],
  )

  const scenarioDemand = Math.round((region.population_estimate || 0) * demandRatio)
  const popDisplay = splitPopulationDisplay(region.population_estimate)
  const isDisabledRegion = region.enabled === false

  // Stable serialization keys so parent re-renders never reset ECharts animations
  const top8Key = top8.map((s) => `${s.shelter_id}:${s.capacity}:${s.name}`).join('|')
  const tierKey = `${tierStats.large.count}:${tierStats.large.capacity}|${tierStats.medium.count}:${tierStats.medium.capacity}|${tierStats.small.count}:${tierStats.small.capacity}|${totalCapacity}`
  const curveKey = useWalkCurve
    ? `walk:${walkMin}|${coverageThresholds.map((c) => `${c.threshold_min}:${c.population_share.toFixed(4)}:${c.covered_nodes}`).join('|')}`
    : `pareto:${sortedShelters.map((s) => `${s.shelter_id}:${s.capacity}`).join('|')}`

  // Chart A: Top-8 Capacity Hub Horizontal Gradient Bar
  const top8Reversed = useMemo(() => [...top8].reverse(), [top8])
  const top8Option = useMemo(() => {
    const labels = top8Reversed.map((s) => compactLabel(s.name, 7))
    const maxCap = Math.max(...top8Reversed.map((s) => s.capacity), 1)
    return {
      animationDuration: 520,
      animationEasing: 'cubicOut',
      tooltip: {
        ...TOOLTIP_CHROME,
        trigger: 'axis',
        axisPointer: { type: 'shadow', shadowStyle: { color: 'rgba(47, 107, 255, 0.05)' } },
        formatter: (params: Array<{ dataIndex: number }>) => {
          const idx = params[0]?.dataIndex
          const s = idx !== undefined ? top8Reversed[idx] : undefined
          if (!s) return ''
          const share = totalCapacity > 0 ? ((s.capacity / totalCapacity) * 100).toFixed(1) : '0.0'
          const areaLine = s.area_sqm ? `<br/>占地面积：<b style="font-family:${NUM_FONT}">${intFmt.format(Math.round(s.area_sqm))}</b> m²` : ''
          return `<strong>${escapeHtml(s.name)}</strong><br/>有效容量：<b style="font-family:${NUM_FONT};color:${BLUE}">${intFmt.format(s.capacity)}</b> 人（占全区 ${share}%）${areaLine}<br/><span style="color:${INK_3};font-size:11px">点击柱条在 3D 地图定位</span>`
        },
      },
      grid: { left: 6, right: 64, top: 8, bottom: 18, containLabel: true },
      xAxis: {
        type: 'value',
        min: 0,
        max: Math.ceil((maxCap * 1.08) / 500) * 500,
        splitNumber: 3,
        axisLine: { show: false },
        axisTick: { show: false },
        splitLine: { lineStyle: { color: GRIDLINE, type: 'dashed' } },
        axisLabel: {
          color: INK_3,
          fontSize: 10.5,
          fontFamily: NUM_FONT,
          formatter: (v: number) => (v >= 1000 ? `${(v / 1000).toFixed(v % 1000 === 0 ? 0 : 1)}k` : String(v)),
        },
      },
      yAxis: {
        type: 'category',
        data: labels,
        axisTick: { show: false },
        axisLine: { lineStyle: { color: HAIRLINE } },
        axisLabel: {
          color: INK_2,
          fontSize: 11.5,
          fontWeight: 600,
          fontFamily: UI_FONT,
        },
      },
      series: [{
        type: 'bar',
        barWidth: 14,
        cursor: onLocateShelter ? 'pointer' : 'default',
        data: top8Reversed.map((s) => {
          const tier = classifyTier(s.capacity)
          const stops = tier === 'large'
            ? [{ offset: 0, color: BLUE }, { offset: 1, color: BLUE_LIGHT }]
            : tier === 'medium'
              ? [{ offset: 0, color: PINE }, { offset: 1, color: PINE_LIGHT }]
              : [{ offset: 0, color: SLATE_MID }, { offset: 1, color: SLATE_LIGHT }]
          return {
            value: s.capacity,
            shelterId: s.shelter_id,
            itemStyle: {
              color: { type: 'linear', x: 0, y: 0, x2: 1, y2: 0, colorStops: stops },
              borderRadius: [0, 5, 5, 0],
            },
          }
        }),
        label: {
          show: true,
          position: 'right',
          distance: 7,
          color: INK,
          fontSize: 11.5,
          fontWeight: 700,
          fontFamily: NUM_FONT,
          formatter: (p: { value: number }) => `${intFmt.format(p.value)} 人`,
        },
      }],
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [top8Key, totalCapacity, Boolean(onLocateShelter)])

  const handleTop8Click = useCallback(
    (params: Record<string, unknown>) => {
      if (!onLocateShelter) return
      const idx = typeof params.dataIndex === 'number' ? params.dataIndex : -1
      const target = top8Reversed[idx]
      if (target) onLocateShelter(target)
    },
    [onLocateShelter, top8Reversed],
  )

  // Chart B: Dual-Ring Capacity Tier & Scale Structure (Inner: Count Share, Outer: Capacity Share)
  const tierOption = useMemo(() => {
    const countData = [
      { name: '大型枢纽', value: tierStats.large.count, itemStyle: { color: BLUE } },
      { name: '中型场所', value: tierStats.medium.count, itemStyle: { color: PINE } },
      { name: '社区微点', value: tierStats.small.count, itemStyle: { color: SLATE_LIGHT } },
    ].filter((d) => d.value > 0)

    const capData = [
      { name: '大型枢纽', value: tierStats.large.capacity, itemStyle: { color: BLUE } },
      { name: '中型场所', value: tierStats.medium.capacity, itemStyle: { color: PINE } },
      { name: '社区微点', value: tierStats.small.capacity, itemStyle: { color: SLATE_TRACK } },
    ].filter((d) => d.value > 0)

    return {
      animationDuration: 540,
      animationEasing: 'cubicOut',
      tooltip: {
        ...TOOLTIP_CHROME,
        trigger: 'item',
        formatter: (p: { seriesName: string; name: string; value: number; percent: number }) => {
          const unit = p.seriesName === '场所数量' ? '处' : '人'
          return `<strong>${p.name}</strong><br/>${p.seriesName}：<b style="font-family:${NUM_FONT}">${intFmt.format(p.value)}</b> ${unit}（<b>${p.percent.toFixed(1)}%</b>）`
        },
      },
      series: [
        {
          name: '场所数量',
          type: 'pie',
          radius: ['46%', '58%'],
          center: ['50%', '50%'],
          avoidLabelOverlap: true,
          itemStyle: { borderColor: '#FFFFFF', borderWidth: 2, borderRadius: 3 },
          label: { show: false },
          labelLine: { show: false },
          emphasis: { scale: true, scaleSize: 4 },
          data: countData,
        },
        {
          name: '容纳人数',
          type: 'pie',
          radius: ['66%', '84%'],
          center: ['50%', '50%'],
          avoidLabelOverlap: true,
          itemStyle: { borderColor: '#FFFFFF', borderWidth: 2.2, borderRadius: 5 },
          label: { show: false },
          labelLine: { show: false },
          emphasis: { scale: true, scaleSize: 5 },
          data: capData,
        },
      ],
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tierKey])

  // Chart C: Multi-Threshold Walking Reachability Area Curve OR Capacity Pareto Cumulative Curve
  const curveOption = useMemo(() => {
    if (useWalkCurve) {
      const labels = coverageThresholds.map((c) => `${c.threshold_min}分钟`)
      const values = coverageThresholds.map((c) => Number((c.population_share * 100).toFixed(1)))
      const maxVal = Math.max(...values, 10)
      const yMax = Math.min(100, Math.ceil((maxVal + 14) / 10) * 10)
      const activeIdx = coverageThresholds.findIndex((c) => c.threshold_min === walkMin)

      return {
        animationDuration: 540,
        animationEasing: 'cubicOut',
        tooltip: {
          ...TOOLTIP_CHROME,
          trigger: 'axis',
          axisPointer: { type: 'line', lineStyle: { color: 'rgba(47, 107, 255, 0.35)', type: 'dashed' } },
          formatter: (params: Array<{ dataIndex: number }>) => {
            const idx = params[0]?.dataIndex
            const c = idx !== undefined ? coverageThresholds[idx] : undefined
            if (!c) return ''
            return `<strong>步行 ${c.threshold_min} 分钟可达阈值</strong><br/>候选可达人口比例：<b style="font-family:${NUM_FONT};color:${BLUE}">${(c.population_share * 100).toFixed(1)}%</b><br/>可达人口：<b style="font-family:${NUM_FONT}">${formatWanPeople(c.population_with_candidate)}</b> 人<br/>覆盖网格：<b style="font-family:${NUM_FONT}">${intFmt.format(c.covered_nodes)}</b> / ${intFmt.format(c.demand_nodes)} 个`
          },
        },
        grid: { left: 8, right: 16, top: 34, bottom: 10, containLabel: true },
        xAxis: {
          type: 'category',
          boundaryGap: true,
          data: labels,
          axisLine: { lineStyle: { color: HAIRLINE } },
          axisTick: { show: false },
          axisLabel: { color: INK_2, fontSize: 11.5, fontWeight: 600, fontFamily: UI_FONT },
        },
        yAxis: {
          type: 'value',
          min: 0,
          max: yMax,
          splitNumber: 3,
          axisLine: { show: false },
          axisTick: { show: false },
          splitLine: { lineStyle: { color: GRIDLINE, type: 'dashed' } },
          axisLabel: {
            color: INK_3,
            fontSize: 10.5,
            fontFamily: NUM_FONT,
            formatter: (v: number) => `${v}%`,
          },
        },
        series: [{
          type: 'line',
          smooth: 0.34,
          symbol: 'circle',
          symbolSize: 8,
          lineStyle: { width: 2.6, color: BLUE },
          areaStyle: {
            color: {
              type: 'linear',
              x: 0,
              y: 0,
              x2: 0,
              y2: 1,
              colorStops: [
                { offset: 0, color: 'rgba(47, 107, 255, 0.24)' },
                { offset: 1, color: 'rgba(47, 107, 255, 0.01)' },
              ],
            },
          },
          markLine: activeIdx >= 0
            ? {
                silent: true,
                symbol: 'none',
                lineStyle: { color: 'rgba(14, 122, 101, 0.45)', type: 'dashed', width: 1.3 },
                label: { show: false },
                data: [{ xAxis: labels[activeIdx] }],
              }
            : undefined,
          data: values.map((val, idx) => {
            const isCurrent = idx === activeIdx
            return {
              value: val,
              symbolSize: isCurrent ? 11 : 7,
              itemStyle: {
                color: isCurrent ? PINE : BLUE,
                borderColor: '#FFFFFF',
                borderWidth: 2,
                shadowColor: isCurrent ? 'rgba(14, 122, 101, 0.38)' : 'rgba(47, 107, 255, 0.26)',
                shadowBlur: isCurrent ? 10 : 5,
              },
              label: isCurrent
                ? {
                    show: true,
                    position: 'top',
                    distance: 9,
                    formatter: `当前 ${val.toFixed(1)}%`,
                    color: PINE_DEEP,
                    fontSize: 11.5,
                    fontWeight: 700,
                    fontFamily: NUM_FONT,
                    backgroundColor: 'rgba(236, 250, 246, 0.96)',
                    borderColor: 'rgba(14, 122, 101, 0.28)',
                    borderWidth: 1,
                    borderRadius: 6,
                    padding: [3, 7],
                  }
                : {
                    show: true,
                    position: 'top',
                    distance: 7,
                    formatter: `${val.toFixed(1)}%`,
                    color: INK,
                    fontSize: 11,
                    fontWeight: 700,
                    fontFamily: NUM_FONT,
                  },
            }
          }),
        }],
      }
    }

    // Fallback: Real Pareto Cumulative Capacity Concentration Curve across all shelters sorted descending
    let running = 0
    const paretoPoints = sortedShelters.map((s, idx) => {
      running += Math.max(0, s.capacity)
      const cumPct = totalCapacity > 0 ? Number(((running / totalCapacity) * 100).toFixed(1)) : 0
      return {
        rank: idx + 1,
        label: `前${idx + 1}`,
        name: s.name,
        cap: s.capacity,
        cumPct,
      }
    })

    return {
      animationDuration: 540,
      animationEasing: 'cubicOut',
      tooltip: {
        ...TOOLTIP_CHROME,
        trigger: 'axis',
        axisPointer: { type: 'line', lineStyle: { color: 'rgba(14, 122, 101, 0.35)', type: 'dashed' } },
        formatter: (params: Array<{ dataIndex: number }>) => {
          const idx = params[0]?.dataIndex
          const pt = idx !== undefined ? paretoPoints[idx] : undefined
          if (!pt) return ''
          return `<strong>第 ${pt.rank} 位 · ${escapeHtml(pt.name)}</strong><br/>单点容量：<b style="font-family:${NUM_FONT}">${intFmt.format(pt.cap)}</b> 人<br/>前 ${pt.rank} 处累计占比：<b style="font-family:${NUM_FONT};color:${PINE}">${pt.cumPct.toFixed(1)}%</b>`
        },
      },
      grid: { left: 8, right: 18, top: 26, bottom: 12, containLabel: true },
      xAxis: {
        type: 'category',
        boundaryGap: false,
        data: paretoPoints.map((p) => p.label),
        axisLine: { lineStyle: { color: HAIRLINE } },
        axisTick: { show: false },
        axisLabel: { color: INK_3, fontSize: 10.5, fontFamily: NUM_FONT },
      },
      yAxis: {
        type: 'value',
        min: 0,
        max: 100,
        splitNumber: 4,
        axisLine: { show: false },
        axisTick: { show: false },
        splitLine: { lineStyle: { color: GRIDLINE, type: 'dashed' } },
        axisLabel: {
          color: INK_3,
          fontSize: 10.5,
          fontFamily: NUM_FONT,
          formatter: (v: number) => `${v}%`,
        },
      },
      series: [{
        type: 'line',
        smooth: 0.3,
        symbol: 'circle',
        symbolSize: 6,
        lineStyle: { width: 2.5, color: PINE },
        areaStyle: {
          color: {
            type: 'linear',
            x: 0,
            y: 0,
            x2: 0,
            y2: 1,
            colorStops: [
              { offset: 0, color: 'rgba(14, 122, 101, 0.22)' },
              { offset: 1, color: 'rgba(14, 122, 101, 0.01)' },
            ],
          },
        },
        data: paretoPoints.map((pt, idx) => {
          const highlight = idx === Math.min(2, paretoPoints.length - 1)
          return {
            value: pt.cumPct,
            symbolSize: highlight ? 10 : 5,
            itemStyle: {
              color: highlight ? PINE : PINE_LIGHT,
              borderColor: '#FFFFFF',
              borderWidth: highlight ? 2 : 1,
            },
            label: highlight
              ? {
                  show: true,
                  position: 'top',
                  distance: 6,
                  formatter: `前${pt.rank}处 ${pt.cumPct.toFixed(1)}%`,
                  color: PINE_DEEP,
                  fontSize: 11,
                  fontWeight: 700,
                  fontFamily: NUM_FONT,
                }
              : { show: false },
          }
        }),
      }],
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [curveKey])

  const largeCapShare = totalCapacity > 0 ? (tierStats.large.capacity / totalCapacity) * 100 : 0
  const largeCountShare = shelterCount > 0 ? (tierStats.large.count / shelterCount) * 100 : 0
  const midCapShare = totalCapacity > 0 ? (tierStats.medium.capacity / totalCapacity) * 100 : 0
  const midCountShare = shelterCount > 0 ? (tierStats.medium.count / shelterCount) * 100 : 0
  const smallCapShare = totalCapacity > 0 ? (tierStats.small.capacity / totalCapacity) * 100 : 0
  const smallCountShare = shelterCount > 0 ? (tierStats.small.count / shelterCount) * 100 : 0

  const centerReadoutPct = tierStats.large.count > 0
    ? largeCapShare
    : tierStats.medium.count > 0
      ? midCapShare
      : smallCapShare
  const centerReadoutLabel = tierStats.large.count > 0
    ? '大型枢纽占比'
    : tierStats.medium.count > 0
      ? '中型场所占比'
      : '社区微点占比'

  return (
    <div className="vz-baseline" aria-label={`${region.town}区域避难体系基线画像`}>
      {/* Top Readiness Header Card */}
      <section className="rp-card vz-baseline-hero">
        <div className="vz-hero-top">
          <div className="rp-pills-left">
            <span className="rp-pill tone-blue">
              <Compass size={12} />
              区域避难体系基线画像
            </span>
            <span className="rp-pill">{region.town}</span>
            <span className="rp-pill num">{walkMin} 分钟步行 · {Math.round(demandRatio * 100)}% 需求</span>
            {isDisabledRegion && (
              <span className="rp-pill tone-damage">
                <i aria-hidden="true" />
                数据核验中 · 暂不支持规划
              </span>
            )}
          </div>

          <div className="vz-hero-actions">
            {onGoPlan && (
              <button type="button" className="rp-back-btn" onClick={onGoPlan}>
                <ArrowLeft size={13} /> 返回沙盘
              </button>
            )}
            {onStartRecovery && !isDisabledRegion && (
              <button type="button" className="vz-primary-cta" onClick={onStartRecovery}>
                <Play size={13} fill="currentColor" />
                一键运行灾后恢复演示
              </button>
            )}
          </div>
        </div>

        <div className="vz-hero-headline-row">
          <div className="vz-hero-titles">
            <h1>{region.town} 应急避难空间基线</h1>
            <p>
              {totalCapacity > 0 && sortedShelters.length >= 3
                ? `全区纳入 ${intFmt.format(shelterCount)} 处有效避难场所，总容量 ${intFmt.format(totalCapacity)} 人；前 3 大枢纽集中承载 ${dec1Fmt.format(top3SharePct)}% 容量，任一枢纽停用都将造成显著供需冲击。`
                : `已加载 ${region.town} 真实空间底图与 ${intFmt.format(shelterCount)} 处避难场所容量数据，可一键发起受灾推演与恢复规划。`}
            </p>
          </div>
        </div>

        <div className="vz-kpi-strip" aria-label="区域基线关键指标">
          <div className="vz-kpi-tile">
            <span className="vz-kpi-label">避难场所数</span>
            <strong className="vz-kpi-val num">
              {intFmt.format(shelterCount)}
              <em>处</em>
            </strong>
            <span className="vz-kpi-sub">
              大型 {tierStats.large.count} · 中型 {tierStats.medium.count} · 微点 {tierStats.small.count}
            </span>
          </div>

          <div className="vz-kpi-tile is-accent-pine">
            <span className="vz-kpi-label">总有效容量</span>
            <strong className="vz-kpi-val num vz-tone-pine">
              {intFmt.format(totalCapacity)}
              <em>人</em>
            </strong>
            <span className="vz-kpi-sub num">单点均值 {intFmt.format(avgCapacity)} 人</span>
          </div>

          <div className="vz-kpi-tile">
            <span className="vz-kpi-label">辖区估算人口</span>
            <strong className="vz-kpi-val num">
              {popDisplay.value}
              {popDisplay.unit && <em>{popDisplay.unit}</em>}
            </strong>
            <span className="vz-kpi-sub num">
              {Math.round(demandRatio * 100)}% 避难需求约 {formatWanPeople(scenarioDemand)} 人
            </span>
          </div>

          <div className="vz-kpi-tile">
            <span className="vz-kpi-label">100m 需求网格</span>
            <strong className="vz-kpi-val num">
              {intFmt.format(region.demand_nodes)}
              <em>个</em>
            </strong>
            <span className="vz-kpi-sub num">
              {activeCoverage
                ? `${activeCoverage.threshold_min}分钟候选可达 ${(activeCoverage.population_share * 100).toFixed(1)}%`
                : `可达 OD ${formatWanPeople(region.reachable_pairs)} 条`}
            </span>
          </div>
        </div>
      </section>

      {/* 3-Chart Regional Baseline Bento */}
      <div className="vz-baseline-grid">
        {/* Chart A: Top-8 Capacity Hub Distribution */}
        <section className="rp-card vz-card vz-baseline-chart" aria-label="避难容量 Top-8 枢纽分布">
          <div className="vz-card-head">
            <div>
              <h3>避难容量 Top-{Math.min(8, top8.length || 8)} 枢纽分布</h3>
              <p>按有效容量降序 · 头部枢纽承载全区主力安置</p>
            </div>
            {onLocateShelter && top8.length > 0 && (
              <span className="rp-pill tone-blue">
                <MapPin size={11} /> 点击定位
              </span>
            )}
          </div>

          {top8.length > 0 ? (
            <ResponsiveEChart
              option={top8Option}
              height={236}
              onClick={onLocateShelter ? handleTop8Click : undefined}
            />
          ) : (
            <p className="vz-empty-note">当前区域暂无避难场所容量明细。</p>
          )}

          <div className="vz-card-foot">
            <div className="vz-swatches">
              <span><i style={{ background: BLUE }} />大型 ≥2,000</span>
              <span><i style={{ background: PINE }} />中型 500–1,999</span>
              <span><i style={{ background: SLATE_MID }} />微点 &lt;500</span>
            </div>
            <span className="num">前 {top8.length} 处占 {dec1Fmt.format(top8SharePct)}%</span>
          </div>
        </section>

        {/* Chart B: Capacity Tier & Scale Structure */}
        <section className="rp-card vz-card vz-baseline-chart" aria-label="容量等级与规模结构">
          <div className="vz-card-head">
            <div>
              <h3>容量等级与规模结构</h3>
              <p>按场所规模统计数量占比与容纳人数占比</p>
            </div>
          </div>

          {totalCapacity > 0 ? (
            <div className="vz-donut-wrap">
              <ResponsiveEChart option={tierOption} height={180} />
              <div className="vz-donut-center" aria-hidden="true">
                <strong className="num">{dec1Fmt.format(centerReadoutPct)}%</strong>
                <span>{centerReadoutLabel}</span>
              </div>
            </div>
          ) : (
            <p className="vz-empty-note">暂无场所规模分级数据。</p>
          )}

          <div className="vz-tier-legend">
            <div className="vz-tier-row">
              <span className="vz-tier-name"><i style={{ background: BLUE }} />大型枢纽 ≥2,000人</span>
              <span className="vz-tier-meta num">{tierStats.large.count} 处 ({largeCountShare.toFixed(0)}%)</span>
              <strong className="vz-tier-cap num">{intFmt.format(tierStats.large.capacity)} 人 ({largeCapShare.toFixed(1)}%)</strong>
            </div>
            <div className="vz-tier-row">
              <span className="vz-tier-name"><i style={{ background: PINE }} />中型场所 500–1,999人</span>
              <span className="vz-tier-meta num">{tierStats.medium.count} 处 ({midCountShare.toFixed(0)}%)</span>
              <strong className="vz-tier-cap num">{intFmt.format(tierStats.medium.capacity)} 人 ({midCapShare.toFixed(1)}%)</strong>
            </div>
            <div className="vz-tier-row">
              <span className="vz-tier-name"><i style={{ background: SLATE_LIGHT }} />社区微点 &lt;500人</span>
              <span className="vz-tier-meta num">{tierStats.small.count} 处 ({smallCountShare.toFixed(0)}%)</span>
              <strong className="vz-tier-cap num">{intFmt.format(tierStats.small.capacity)} 人 ({smallCapShare.toFixed(1)}%)</strong>
            </div>
          </div>
        </section>

        {/* Chart C: Walking Network Reachability / Capacity Pareto Concentration Curve */}
        <section
          className="rp-card vz-card vz-baseline-chart"
          aria-label={useWalkCurve ? '步行网络可达特征曲线' : '避难容量帕累托累计集中度曲线'}
        >
          <div className="vz-card-head">
            <div>
              <h3>{useWalkCurve ? '步行网络可达特征' : '避难容量集中度曲线'}</h3>
              <p>
                {useWalkCurve
                  ? '多步行阈值候选可达人口占比（不含容量上限竞争）'
                  : '按容量降序累计占比 · 量化头部枢纽集中风险'}
              </p>
            </div>
            <span className="rp-pill tone-pine num">
              <TrendingUp size={11} />
              {useWalkCurve ? `${coverageThresholds.length} 档阈值` : '帕累托曲线'}
            </span>
          </div>

          <ResponsiveEChart option={curveOption} height={192} />

          <div className="vz-insight-box">
            {useWalkCurve && activeCoverage ? (
              <>
                <span className="vz-insight-badge">{activeCoverage.threshold_min}分钟</span>
                <p>
                  可达 <b className="num">{splitPopulationDisplay(activeCoverage.population_with_candidate).value}{splitPopulationDisplay(activeCoverage.population_with_candidate).unit}</b>
                  （<b className="num">{(activeCoverage.population_share * 100).toFixed(1)}%</b>）·{' '}
                  <b className="num">{intFmt.format(activeCoverage.covered_nodes)}</b>/{intFmt.format(activeCoverage.demand_nodes)} 网格
                </p>
              </>
            ) : (
              <>
                <span className="vz-insight-badge">集中度</span>
                <p>
                  前 <b className="num">3</b> 处占 <b className="num">{dec1Fmt.format(top3SharePct)}%</b> · 前{' '}
                  <b className="num">{Math.min(8, sortedShelters.length)}</b> 处占{' '}
                  <b className="num">{dec1Fmt.format(top8SharePct)}%</b>
                </p>
              </>
            )}
          </div>
        </section>
      </div>
    </div>
  )
}

/* ==================== 2. DiagnosticVisualDashboard ==================== */
export function DiagnosticVisualDashboard({
  turn,
  isStress,
  shelters,
  layers,
  conditionsLabel,
  onOpenEvidence,
  onStartRecovery,
  onGoPlan,
  onLocateShelter,
  headerExtra,
  onRollbackStage,
}: DiagnosticVisualDashboardProps) {
  const served = num(turn.metrics?.served_demand) ?? 0
  const total = num(turn.metrics?.total_demand)
  const coverage = num(turn.metrics?.coverage_ratio)
    ?? (total !== null && total > 0 ? served / total : null)
  const walk = num(turn.metrics?.weighted_walk_time_min)
  const unserved = total !== null ? Math.max(0, total - served) : 0

  const mergedShelters = useMemo(
    () => mergeSheltersWithProposed(shelters, layers),
    [layers, shelters],
  )

  const shelterById = useMemo(
    () => new Map(mergedShelters.map((s) => [s.shelter_id, s])),
    [mergedShelters],
  )

  const utilRows = useMemo(
    () => pickUtilizationRows(layers, isStress
      ? ['shelter_utilization_damaged', 'shelter_utilization', 'shelter_utilization_baseline']
      : ['shelter_utilization', 'shelter_utilization_baseline']),
    [isStress, layers],
  )

  const utilAnalysis = useMemo(() => {
    const rowById = new Map(utilRows.map((r) => [r.shelter_id, r]))
    let full = 0
    let high = 0
    let spare = 0
    let disabled = 0

    type LoadedRow = {
      id: string
      shelter?: ShelterRecord
      name: string
      load: number
      capacity: number
      utilPct: number
      bucket: Exclude<UtilBucket, 'expanded'>
    }
    const items: LoadedRow[] = []

    const allIds = new Set<string>([
      ...mergedShelters.map((s) => s.shelter_id),
      ...utilRows.map((r) => r.shelter_id),
    ])

    for (const id of allIds) {
      const s = shelterById.get(id)
      const fb = !s ? resolveVirtualShelterFallback(id) : null
      const r = rowById.get(id)
      const rowCap = num(r?.capacity_persons)
      const fallbackCap = s?.capacity ?? fb?.capacity ?? 0
      const load = num(r?.load_persons) ?? 0
      const rawUtil = num(r?.utilization)
      const statusStr = typeof r?.status === 'string' ? r.status.toLowerCase() : ''
      const isDisabled = statusStr === 'disabled'
        || statusStr === 'damaged'
        || (rowCap !== null && rowCap <= 0 && fallbackCap > 0 && load <= 0)
      const cap = isDisabled
        ? 0
        : (rowCap !== null && rowCap > 0 ? rowCap : fallbackCap)

      let bucket: Exclude<UtilBucket, 'expanded'>
      let utilPct = 0
      if (isDisabled) {
        bucket = 'disabled'
        disabled += 1
      } else {
        utilPct = rawUtil !== null
          ? rawUtil * 100
          : cap > 0
            ? (load / cap) * 100
            : 0
        if (utilPct >= 99.5) {
          bucket = 'full'
          full += 1
        } else if (utilPct >= 80) {
          bucket = 'high'
          high += 1
        } else {
          bucket = 'spare'
          spare += 1
        }
      }

      if (r) {
        items.push({
          id,
          shelter: s,
          name: s?.name ?? fb?.name ?? id,
          load: Math.round(load),
          capacity: Math.round(cap),
          utilPct,
          bucket,
        })
      }
    }

    const topLoaded = [...items]
      .filter((i) => i.load > 0)
      .sort((a, b) => b.load - a.load)
      .slice(0, 6)

    return {
      hasRows: utilRows.length > 0,
      totalCount: allIds.size,
      full,
      high,
      spare,
      disabled,
      topLoaded,
    }
  }, [mergedShelters, shelterById, utilRows])

  const coveragePct = coverage !== null ? (coverage <= 1 ? coverage * 100 : coverage) : 0
  const gaugeOption = useMemo(() => {
    const servedRounded = Math.round(served)
    const gapRounded = Math.round(unserved)
    const servedColor = isStress ? OCHRE : PINE

    return {
      animationDuration: 520,
      animationEasing: 'cubicOut',
      tooltip: {
        ...TOOLTIP_CHROME,
        trigger: 'item',
        formatter: (p: { name: string; value: number; percent: number }) =>
          `<strong>${p.name}</strong><br/>人数：<b style="font-family:${NUM_FONT}">${intFmt.format(p.value)}</b> 人（${p.percent.toFixed(1)}%）`,
      },
      series: [{
        type: 'pie',
        radius: ['60%', '80%'],
        center: ['50%', '50%'],
        startAngle: 90,
        avoidLabelOverlap: true,
        itemStyle: { borderColor: '#FFFFFF', borderWidth: 2.5, borderRadius: 5 },
        label: { show: false },
        labelLine: { show: false },
        data: [
          {
            name: '已覆盖安置',
            value: servedRounded,
            itemStyle: {
              color: servedColor,
              shadowColor: isStress ? 'rgba(194, 130, 34, 0.25)' : 'rgba(14, 122, 101, 0.28)',
              shadowBlur: 10,
            },
          },
          ...(gapRounded > 0
            ? [{
                name: '未覆盖缺口',
                value: gapRounded,
                itemStyle: {
                  color: 'rgba(217, 71, 43, 0.11)',
                  borderColor: 'rgba(217, 71, 43, 0.30)',
                  borderWidth: 1,
                },
              }]
            : []),
        ],
      }],
    }
  }, [isStress, served, unserved])

  const topLoadedRev = useMemo(() => [...utilAnalysis.topLoaded].reverse(), [utilAnalysis.topLoaded])
  const topLoadedKey = topLoadedRev.map((i) => `${i.id}:${i.load}:${Math.round(i.utilPct)}:${i.bucket}`).join('|')

  const utilBarOption = useMemo(() => {
    const bucketColor = (b: Exclude<UtilBucket, 'expanded'>) => {
      if (b === 'full') return SLATE_FULL
      if (b === 'high') return OCHRE
      if (b === 'disabled') return VERMILION
      return PINE
    }
    const maxLoad = Math.max(...topLoadedRev.map((i) => i.load), 1)
    const axis = niceAxisMax(maxLoad, 3)
    return {
      animationDuration: 480,
      animationEasing: 'cubicOut',
      tooltip: {
        ...TOOLTIP_CHROME,
        trigger: 'axis',
        axisPointer: { type: 'shadow', shadowStyle: { color: 'rgba(47, 107, 255, 0.05)' } },
        formatter: (params: Array<{ dataIndex: number }>) => {
          const idx = params[0]?.dataIndex
          const item = idx !== undefined ? topLoadedRev[idx] : undefined
          if (!item) return ''
          return `<strong>${escapeHtml(item.name)}</strong><br/>实际分配：<b style="font-family:${NUM_FONT}">${intFmt.format(item.load)}</b> / ${intFmt.format(item.capacity)} 人<br/>负荷率：<b style="font-family:${NUM_FONT}">${item.utilPct.toFixed(0)}%</b>`
        },
      },
      grid: { left: 6, right: 94, top: 6, bottom: 16, containLabel: true },
      xAxis: {
        type: 'value',
        min: 0,
        max: axis.max,
        interval: axis.interval,
        axisLine: { show: false },
        axisTick: { show: false },
        splitLine: { lineStyle: { color: GRIDLINE, type: 'dashed' } },
        axisLabel: {
          color: INK_3,
          fontSize: 10.5,
          fontFamily: NUM_FONT,
          formatter: (v: number) => intFmt.format(v),
        },
      },
      yAxis: {
        type: 'category',
        data: topLoadedRev.map((i) => compactLabel(i.name, 8)),
        axisTick: { show: false },
        axisLine: { lineStyle: { color: HAIRLINE } },
        axisLabel: { color: INK_2, fontSize: 11.5, fontWeight: 600, fontFamily: UI_FONT },
      },
      series: [{
        type: 'bar',
        barWidth: 14,
        cursor: onLocateShelter ? 'pointer' : 'default',
        data: topLoadedRev.map((item) => ({
          value: item.load,
          utilPct: item.utilPct,
          itemStyle: {
            color: bucketColor(item.bucket),
            borderRadius: [0, 5, 5, 0],
          },
        })),
        label: {
          show: true,
          position: 'right',
          distance: 7,
          color: INK,
          fontSize: 11,
          fontWeight: 700,
          fontFamily: NUM_FONT,
          formatter: (p: { value: number; data: { utilPct: number } }) =>
            `${intFmt.format(p.value)}人 · ${Math.round(p.data.utilPct)}%`,
        },
      }],
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [topLoadedKey, Boolean(onLocateShelter)])

  const handleDiagBarClick = useCallback(
    (params: Record<string, unknown>) => {
      if (!onLocateShelter) return
      const idx = typeof params.dataIndex === 'number' ? params.dataIndex : -1
      const target = topLoadedRev[idx]?.shelter
      if (target && Number.isFinite(target.lon) && Number.isFinite(target.lat)) {
        onLocateShelter(target)
      }
    },
    [onLocateShelter, topLoadedRev],
  )

  const bucketTotal = Math.max(1, utilAnalysis.full + utilAnalysis.high + utilAnalysis.spare + utilAnalysis.disabled)

  return (
    <div className="vz-diag" aria-label={isStress ? '受灾模拟诊断看板' : '现状评估诊断看板'}>
      {/* Header + Compact KPI Bar */}
      <section className="rp-card vz-diag-hero">
        <div className="vz-hero-top">
          <div className="rp-pills-left">
            <span className={`rp-pill ${isStress ? 'tone-damage' : 'tone-blue'}`}>
              {isStress && <i aria-hidden="true" />}
              {isStress ? '受灾模拟已完成' : '现状评估已完成'}
            </span>
            <span className="rp-pill">{conditionsLabel}</span>
            {headerExtra}
          </div>

          <div className="vz-hero-actions">
            {onRollbackStage && (
              <button
                type="button"
                className="rp-rollback-btn"
                onClick={onRollbackStage}
                title={isStress ? '撤回受灾模拟阶段结果' : '撤回现状评估阶段结果'}
              >
                <Undo2 size={12.5} aria-hidden="true" /> 撤回本阶段
              </button>
            )}
            {onGoPlan && (
              <button type="button" className="rp-back-btn" onClick={onGoPlan}>
                <ArrowLeft size={13} /> 返回沙盘
              </button>
            )}
            {turn.result_id && (
              <button
                type="button"
                className="vz-audit-chip"
                onClick={() => onOpenEvidence(turn.result_id ?? null)}
              >
                <ShieldCheck size={14} />
                <span>校验明细</span>
                <ArrowUpRight size={12} />
              </button>
            )}
            {onStartRecovery && (
              <button type="button" className="vz-primary-cta" onClick={onStartRecovery}>
                <Play size={13} fill="currentColor" />
                生成灾后恢复方案
              </button>
            )}
          </div>
        </div>

        <div className="vz-diag-head-grid">
          <div className="vz-hero-titles">
            <h1>{isStress ? '受灾模拟结果' : '现状评估'}</h1>
            <p>{conditionsLabel} 下的真实路网容量约束分配诊断，可继续生成最优恢复方案。</p>
          </div>

          <div className="vz-diag-kpis">
            <div className="vz-kpi-tile">
              <span className="vz-kpi-label">可安置人数</span>
              <strong className="vz-kpi-val num">
                {intFmt.format(Math.round(served))}
                <em>人</em>
              </strong>
              <span className="vz-kpi-sub num">
                {total !== null ? `总需求 ${intFmt.format(Math.round(total))} 人` : '容量上限内分配'}
              </span>
            </div>

            <div className="vz-kpi-tile is-accent-pine">
              <span className="vz-kpi-label">需求覆盖率</span>
              <strong className={`vz-kpi-val num ${isStress ? 'vz-tone-ochre' : 'vz-tone-pine'}`}>
                {pct(coverage)}
              </strong>
              <span className="vz-kpi-sub">实际可达且有余量</span>
            </div>

            <div className="vz-kpi-tile">
              <span className="vz-kpi-label">平均步行时间</span>
              <strong className="vz-kpi-val num">
                {walk !== null ? (
                  <>
                    {walk.toFixed(1)}
                    <em>分钟</em>
                  </>
                ) : (
                  '—'
                )}
              </strong>
              <span className="vz-kpi-sub">按已安置人数加权</span>
            </div>
          </div>
        </div>
      </section>

      {/* 2-Column Diagnostic Charts */}
      <div className="vz-diag-grid">
        {/* Left: Demand Coverage Ring */}
        <section className="rp-card vz-card" aria-label="避难需求覆盖构成">
          <div className="vz-card-head">
            <div>
              <h3>避难需求覆盖与缺口构成</h3>
              <p>已覆盖安置人数 vs 未覆盖避难缺口</p>
            </div>
            <span className="rp-pill num">{walk !== null ? `加权步行 ${walk.toFixed(1)} 分` : conditionsLabel}</span>
          </div>

          <div className="vz-donut-wrap">
            <ResponsiveEChart option={gaugeOption} height={198} />
            <div className="vz-donut-center" aria-hidden="true">
              <strong className={`num ${isStress ? 'vz-tone-ochre' : 'vz-tone-pine'}`}>
                {coverage !== null ? `${coveragePct.toFixed(1)}%` : '—'}
              </strong>
              <span>需求覆盖率</span>
            </div>
          </div>

          <div className="vz-mini-metrics">
            <div className="vz-mini-metric">
              <span><i style={{ background: isStress ? OCHRE : PINE }} />已覆盖安置</span>
              <strong className="num">{intFmt.format(Math.round(served))} 人</strong>
            </div>
            <div className="vz-mini-metric">
              <span><i style={{ background: VERMILION }} />未覆盖缺口</span>
              <strong className="num">{total !== null ? `${intFmt.format(Math.round(unserved))} 人` : '—'}</strong>
            </div>
            <div className="vz-mini-metric">
              <span><i style={{ background: BLUE }} />加权步行时间</span>
              <strong className="num">{walk !== null ? `${walk.toFixed(1)} 分钟` : '—'}</strong>
            </div>
          </div>
        </section>

        {/* Right: Full-Region Shelter Utilization Distribution */}
        <section className="rp-card vz-card" aria-label="全区避难场所负荷分布">
          <div className="vz-card-head">
            <div>
              <h3>全区避难场所负荷分布</h3>
              <p>
                {utilAnalysis.hasRows
                  ? `全区 ${utilAnalysis.totalCount} 处场所负荷状态与主力承接 Top-${utilAnalysis.topLoaded.length}`
                  : '等待场所级负荷图层返回'}
              </p>
            </div>
            {onLocateShelter && utilAnalysis.topLoaded.length > 0 && (
              <span className="rp-pill tone-blue">
                <MapPin size={11} /> 点击定位
              </span>
            )}
          </div>

          {utilAnalysis.hasRows ? (
            <>
              {/* Proportional full-region status strip */}
              <div className="vz-status-strip-block">
                <div className="vz-stacked-bar" role="img" aria-label="场所负荷状态分布条">
                  {utilAnalysis.full > 0 && (
                    <span
                      style={{ width: `${(utilAnalysis.full / bucketTotal) * 100}%`, background: SLATE_FULL }}
                      title={`满载 ≥100%：${utilAnalysis.full} 处`}
                    />
                  )}
                  {utilAnalysis.high > 0 && (
                    <span
                      style={{ width: `${(utilAnalysis.high / bucketTotal) * 100}%`, background: OCHRE }}
                      title={`紧张 80–99%：${utilAnalysis.high} 处`}
                    />
                  )}
                  {utilAnalysis.spare > 0 && (
                    <span
                      style={{ width: `${(utilAnalysis.spare / bucketTotal) * 100}%`, background: PINE }}
                      title={`余量 <80%：${utilAnalysis.spare} 处`}
                    />
                  )}
                  {utilAnalysis.disabled > 0 && (
                    <span
                      style={{ width: `${(utilAnalysis.disabled / bucketTotal) * 100}%`, background: VERMILION }}
                      title={`受灾停用：${utilAnalysis.disabled} 处`}
                    />
                  )}
                </div>

                <div className="vz-status-counts">
                  <span><i style={{ background: SLATE_FULL }} />满载 ≥100% <b className="num">{utilAnalysis.full}</b></span>
                  <span><i style={{ background: OCHRE }} />紧张 80–99% <b className="num">{utilAnalysis.high}</b></span>
                  <span><i style={{ background: PINE }} />余量 &lt;80% <b className="num">{utilAnalysis.spare}</b></span>
                  <span><i style={{ background: VERMILION }} />停用 <b className="num">{utilAnalysis.disabled}</b></span>
                </div>
              </div>

              {utilAnalysis.topLoaded.length > 0 ? (
                <ResponsiveEChart
                  option={utilBarOption}
                  height={186}
                  onClick={onLocateShelter ? handleDiagBarClick : undefined}
                />
              ) : (
                <p className="vz-empty-note">暂无非零负荷分配记录。</p>
              )}
            </>
          ) : (
            <div className="vz-empty-chart-box">
              <Layers size={20} />
              <p>本次结果仅返回汇总指标，未包含各场所负荷明细。</p>
            </div>
          )}
        </section>
      </div>
    </div>
  )
}

function formatTierShort(tierLabel?: string | null, tier?: 1 | 2): string {
  if (tierLabel) {
    const cleaned = tierLabel.replace(/档$/, '').trim()
    if (cleaned) return cleaned
  }
  if (tier === 1) return 'Ⅰ'
  if (tier === 2) return 'Ⅱ'
  return ''
}

function shortSlotName(name: string, chars: number): string {
  const clean = compactLabel(name, 12)
    .replace(/…$/, '')
    .replace(/^石岐实验小学$/, chars <= 5 ? '石岐实小' : '石岐实验小学')
  return clean.slice(0, chars)
}

function formatSlotLabel(
  opt: StrategyOptionCost,
  sharePct: number,
  totalSegments: number,
): string {
  const tierShort = formatTierShort(opt.tierLabel)
  if (totalSegments <= 2 && sharePct >= 36) {
    const nm = shortSlotName(opt.name, 5)
    return tierShort ? `${nm}·${tierShort}·${opt.cost}` : `${nm} · ${opt.cost}`
  }
  if (sharePct >= 28) {
    const nm = shortSlotName(opt.name, 3)
    return `${nm}${tierShort}·${opt.cost}`
  }
  if (sharePct >= 21) {
    const nm = shortSlotName(opt.name, 2)
    return tierShort ? `${nm}${tierShort}·${opt.cost}` : `${nm}·${opt.cost}`
  }
  if (sharePct >= 14) {
    const nm = shortSlotName(opt.name, 2)
    return tierShort ? `${nm}${tierShort}` : `${nm}·${opt.cost}`
  }
  return tierShort ? `${tierShort}·${opt.cost}` : String(opt.cost)
}

function formatIdleLabel(idle: number, budget: number): string {
  const pctShare = budget > 0 ? (idle / budget) * 100 : 0
  if (pctShare >= 22) return `闲置 ${idle}`
  if (pctShare >= 10) return `闲${idle}`
  return String(idle)
}

/* ==================== 3. StrategyMechanismChart ==================== */
export function StrategyMechanismChart({
  mipGain,
  greedyGain,
  greedyAvailable = true,
  budget,
  mipCost,
  greedyCost,
  mipSelectedNames,
  greedySelectedNames,
  mipOptionCosts,
  greedyOptionCosts,
  mipWalkMin,
  greedyWalkMin,
}: StrategyMechanismChartProps) {
  const mGain = Math.max(0, Math.round(mipGain))
  const gGain = Math.max(0, Math.round(greedyGain))
  const delta = mGain - gGain

  const mipSlotKey = (mipOptionCosts ?? []).map((o) => `${o.optionId ?? ''}:${o.name}:${o.cost}:${o.gain}:${o.tierLabel ?? ''}`).join('|')
  const greedySlotKey = (greedyOptionCosts ?? []).map((o) => `${o.optionId ?? ''}:${o.name}:${o.cost}:${o.gain}:${o.tierLabel ?? ''}`).join('|')

  const barOption = useMemo(() => {
    const maxVal = Math.max(mGain, gGain, 1)
    const axis = niceAxisMax(maxVal, 4)
    return {
      animationDuration: 460,
      animationEasing: 'cubicOut',
      tooltip: {
        ...TOOLTIP_CHROME,
        trigger: 'axis',
        axisPointer: { type: 'none' },
        formatter: (params: Array<{ name: string; value: number }>) => {
          const p = params[0]
          if (!p) return ''
          const isMip = p.name === '全局优化'
          const opts = isMip ? mipOptionCosts : greedyOptionCosts
          const names = isMip ? mipSelectedNames : greedySelectedNames
          const picked = opts && opts.length > 0
            ? `<br/>方案：${escapeHtml(opts.map((o) => `${compactLabel(o.name, 7)}${o.tierLabel ? `(${o.tierLabel})` : ''}`).join(' + '))}`
            : names.length > 0
              ? `<br/>方案：${escapeHtml(names.map((n) => compactLabel(n, 8)).join(' + '))}`
              : ''
          const walk = isMip ? mipWalkMin : greedyWalkMin
          const walkLine = walk !== null && walk !== undefined && Number.isFinite(walk)
            ? `<br/>加权步行：<b style="font-family:${NUM_FONT}">${walk.toFixed(1)}</b> 分钟`
            : ''
          return `<strong>${p.name}</strong><br/>新增安置：<b style="font-family:${NUM_FONT}">+${intFmt.format(p.value)}</b> 人${picked}${walkLine}`
        },
      },
      grid: { left: 4, right: 68, top: 4, bottom: 2, containLabel: true },
      xAxis: {
        type: 'value',
        min: 0,
        max: axis.max,
        interval: axis.interval,
        axisLine: { show: false },
        axisTick: { show: false },
        splitLine: { lineStyle: { color: GRIDLINE, type: 'dashed' } },
        axisLabel: {
          color: INK_3,
          fontSize: 10.5,
          fontFamily: NUM_FONT,
          formatter: (v: number) => intFmt.format(v),
        },
      },
      yAxis: {
        type: 'category',
        data: ['逐个挑选', '全局优化'],
        axisTick: { show: false },
        axisLine: { lineStyle: { color: HAIRLINE } },
        axisLabel: {
          color: INK_2,
          fontSize: 12,
          fontWeight: 600,
          fontFamily: UI_FONT,
        },
      },
      series: [{
        type: 'bar',
        barWidth: 17,
        data: [
          {
            value: gGain,
            itemStyle: {
              color: {
                type: 'linear',
                x: 0,
                y: 0,
                x2: 1,
                y2: 0,
                colorStops: [
                  { offset: 0, color: SLATE_TRACK },
                  { offset: 1, color: '#B4C0CF' },
                ],
              },
              borderRadius: [0, 5, 5, 0],
            },
            label: {
              show: true,
              position: 'right',
              distance: 7,
              color: INK_2,
              fontSize: 12,
              fontWeight: 700,
              fontFamily: NUM_FONT,
              formatter: () => `+${intFmt.format(gGain)} 人`,
            },
          },
          {
            value: mGain,
            itemStyle: {
              color: {
                type: 'linear',
                x: 0,
                y: 0,
                x2: 1,
                y2: 0,
                colorStops: [
                  { offset: 0, color: PINE },
                  { offset: 1, color: PINE_LIGHT },
                ],
              },
              borderRadius: [0, 5, 5, 0],
            },
            label: {
              show: true,
              position: 'right',
              distance: 7,
              color: PINE_DEEP,
              fontSize: 12.5,
              fontWeight: 700,
              fontFamily: NUM_FONT,
              formatter: () => `+${intFmt.format(mGain)} 人`,
            },
          },
        ],
      }],
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mGain, gGain, mipSlotKey, greedySlotKey, mipSelectedNames.join('|'), greedySelectedNames.join('|'), mipWalkMin ?? -1, greedyWalkMin ?? -1])

  const effectiveBudget = budget !== null && budget > 0 ? budget : null
  const resolvedMipCost = mipCost ?? (mipOptionCosts?.length
    ? mipOptionCosts.reduce((s, o) => s + o.cost, 0)
    : null)
  const resolvedGreedyCost = greedyCost ?? (greedyOptionCosts?.length
    ? greedyOptionCosts.reduce((s, o) => s + o.cost, 0)
    : null)

  const showBudgetSlots = effectiveBudget !== null && (resolvedMipCost !== null || (mipOptionCosts?.length ?? 0) > 0)
  const showGreedySlots = showBudgetSlots
    && greedyAvailable
    && (resolvedGreedyCost !== null || (greedyOptionCosts?.length ?? 0) > 0)

  const mipSegments: Array<{ key: string; label: string; title: string; cost: number; shade: number }> = (() => {
    if (mipOptionCosts && mipOptionCosts.length > 0 && effectiveBudget !== null) {
      return mipOptionCosts.map((o, idx) => {
        const sharePct = (o.cost / effectiveBudget) * 100
        return {
          key: o.optionId ?? `${o.name}-${idx}`,
          label: formatSlotLabel(o, sharePct, mipOptionCosts.length),
          title: `${o.name}${o.tierLabel ? `（${o.tierLabel}）` : ''} · 扩容 +${intFmt.format(o.gain)} 人 · 成本 ${o.cost} 单位`,
          cost: o.cost,
          shade: idx % 3,
        }
      })
    }
    if (resolvedMipCost !== null && resolvedMipCost > 0) {
      return [{ key: 'mip-total', label: `已用 ${resolvedMipCost}`, title: `全局优化已用 ${resolvedMipCost} 单位`, cost: resolvedMipCost, shade: 0 }]
    }
    return []
  })()

  const greedySegments: Array<{ key: string; label: string; title: string; cost: number; shade: number }> = (() => {
    if (greedyOptionCosts && greedyOptionCosts.length > 0 && effectiveBudget !== null) {
      return greedyOptionCosts.map((o, idx) => {
        const sharePct = (o.cost / effectiveBudget) * 100
        return {
          key: o.optionId ?? `${o.name}-${idx}`,
          label: formatSlotLabel(o, sharePct, greedyOptionCosts.length),
          title: `${o.name}${o.tierLabel ? `（${o.tierLabel}）` : ''} · 扩容 +${intFmt.format(o.gain)} 人 · 成本 ${o.cost} 单位`,
          cost: o.cost,
          shade: idx % 2,
        }
      })
    }
    if (resolvedGreedyCost !== null && resolvedGreedyCost > 0) {
      return [{ key: 'greedy-total', label: `已用 ${resolvedGreedyCost}`, title: `逐个挑选已用 ${resolvedGreedyCost} 单位`, cost: resolvedGreedyCost, shade: 0 }]
    }
    return []
  })()

  const mipIdle = effectiveBudget !== null && resolvedMipCost !== null
    ? Math.max(0, effectiveBudget - resolvedMipCost)
    : 0
  const greedyIdle = effectiveBudget !== null && resolvedGreedyCost !== null
    ? Math.max(0, effectiveBudget - resolvedGreedyCost)
    : 0
  const mipUtilPct = effectiveBudget !== null && resolvedMipCost !== null
    ? Math.min(100, Math.round((resolvedMipCost / effectiveBudget) * 100))
    : null
  const greedyUtilPct = effectiveBudget !== null && resolvedGreedyCost !== null
    ? Math.min(100, Math.round((resolvedGreedyCost / effectiveBudget) * 100))
    : null

  const hasMultiTier = Boolean(
    mipOptionCosts?.some((o) => Boolean(o.tierLabel))
    || greedyOptionCosts?.some((o) => Boolean(o.tierLabel)),
  )

  const walkSaved = mipWalkMin !== null && mipWalkMin !== undefined
    && greedyWalkMin !== null && greedyWalkMin !== undefined
    && Number.isFinite(mipWalkMin) && Number.isFinite(greedyWalkMin)
    ? greedyWalkMin - mipWalkMin
    : null

  return (
    <section className="rp-card vz-card vz-strategy-card" aria-label="全局优化与逐个挑选策略对比">
      <div>
        <div className="vz-card-head">
          <div>
            <h3>全局优化 vs 逐个挑选</h3>
            <p>{hasMultiTier ? '同预算多档位组合寻优 vs 单点贪心' : '同预算下组合寻优与单点贪心的增益差距'}</p>
          </div>
          {greedyAvailable && delta > 0 ? (
            <span className="rp-pill tone-pine num">多安置 +{intFmt.format(delta)} 人</span>
          ) : effectiveBudget !== null ? (
            <span className="rp-pill num">预算 {effectiveBudget} 单位</span>
          ) : null}
        </div>

        {greedyAvailable ? (
          <ResponsiveEChart option={barOption} height={88} />
        ) : (
          <div className="vz-empty-chart-box is-compact">
            <p>本次结果未返回贪心对照数据。</p>
          </div>
        )}

        {/* Budget Slot Allocation Visual */}
        {showBudgetSlots && effectiveBudget !== null && (
          <div className="vz-slots-well" aria-label="预算单位利用率对比">
            <div className="vz-slots-head">
              <strong>预算单位利用率</strong>
              <span className="num">预算上限 {effectiveBudget} 单位</span>
            </div>

            <div className="vz-slot-row">
              <span className="vz-slot-tag is-mip">全局</span>
              <div className={`vz-slot-track ${mipSegments.length >= 3 ? 'is-dense' : ''}`}>
                {mipSegments.map((seg) => (
                  <div
                    key={seg.key}
                    className={`vz-slot-block is-mip-${seg.shade}`}
                    style={{ width: `${Math.min(100, (seg.cost / effectiveBudget) * 100)}%` }}
                    title={seg.title}
                  >
                    <span>{seg.label}</span>
                  </div>
                ))}
                {mipIdle > 0 && (
                  <div
                    className="vz-slot-block is-idle-soft"
                    style={{ width: `${(mipIdle / effectiveBudget) * 100}%` }}
                    title={`剩余 ${mipIdle} 单位`}
                  >
                    <span>{formatIdleLabel(mipIdle, effectiveBudget).replace(/^闲置 /, '余').replace(/^闲/, '余')}</span>
                  </div>
                )}
              </div>
              <span className="vz-slot-stat num is-mip">
                {resolvedMipCost}/{effectiveBudget}
                {mipUtilPct !== null ? ` (${mipUtilPct}%)` : ''}
              </span>
            </div>

            {showGreedySlots && (
              <div className="vz-slot-row">
                <span className="vz-slot-tag is-greedy">贪心</span>
                <div className={`vz-slot-track ${greedySegments.length >= 3 ? 'is-dense' : ''}`}>
                  {greedySegments.map((seg) => (
                    <div
                      key={seg.key}
                      className={`vz-slot-block is-greedy-${seg.shade}`}
                      style={{ width: `${Math.min(100, (seg.cost / effectiveBudget) * 100)}%` }}
                      title={seg.title}
                    >
                      <span>{seg.label}</span>
                    </div>
                  ))}
                  {greedyIdle > 0 && (
                    <div
                      className="vz-slot-block is-stranded"
                      style={{ width: `${(greedyIdle / effectiveBudget) * 100}%` }}
                      title={`预算闲置 ${greedyIdle} 单位`}
                    >
                      <span>{formatIdleLabel(greedyIdle, effectiveBudget)}</span>
                    </div>
                  )}
                </div>
                <span className="vz-slot-stat num is-greedy">
                  {resolvedGreedyCost}/{effectiveBudget}
                  {greedyUtilPct !== null ? ` (${greedyUtilPct}%)` : ''}
                </span>
              </div>
            )}
          </div>
        )}
      </div>

      {greedyAvailable ? (
        <p className={`vz-strategy-conclusion ${delta > 0 ? '' : 'is-tie'}`}>
          {delta > 0 ? (
            <>
              全局优化多服务 <b className="num">+{intFmt.format(delta)}</b> 人
              {walkSaved !== null && walkSaved >= 0.05 && (
                <em className="vz-walk-save num"> · 步行快 {walkSaved.toFixed(1)}分</em>
              )}
              <span>
                {showGreedySlots && greedyIdle > mipIdle
                  ? `协同满额组合释放 ${greedyIdle - mipIdle} 单位闲置预算，避开单点贪心陷阱`
                  : hasMultiTier
                    ? '统筹多点档位互斥与路网互补，求得全局最优组合'
                    : '统筹预算余量与周边覆盖关系，求得全局最优组合'}
              </span>
            </>
          ) : (
            <>
              本次两种方法结果一致
              <span>当前预算与候选条件下，逐个挑选恰好达到全局最优</span>
            </>
          )}
        </p>
      ) : (
        <p className="vz-strategy-conclusion is-tie">
          全局优化净增 <b className="num">+{intFmt.format(mGain)}</b> 人
          <span>基于混合整数规划在预算上限内自动选优</span>
        </p>
      )}
    </section>
  )
}

/* ==================== 4. ShelterSystemStructureChart ==================== */
type SiteImpactRow = {
  id: string | null
  fullName: string
  shortName: string
  magnitude: number
  kind: 'loss' | 'gain'
  detail: string
}

export function ShelterSystemStructureChart({
  baselineServed,
  damagedServed,
  recoveredServed,
  recoveryRatio,
  layers,
  shelters,
  damagedIds,
  expandedIds,
  onLocateShelter,
}: ShelterSystemStructureChartProps) {
  const damagedSet = useMemo(() => new Set(damagedIds), [damagedIds])
  const expandedSet = useMemo(() => new Set(expandedIds), [expandedIds])
  const mergedShelters = useMemo(
    () => mergeSheltersWithProposed(shelters, layers, undefined, [...damagedIds, ...expandedIds]),
    [damagedIds, expandedIds, layers, shelters],
  )
  const shelterById = useMemo(
    () => new Map(mergedShelters.map((s) => [s.shelter_id, s])),
    [mergedShelters],
  )

  const keptVal = Math.max(0, Math.round(Math.min(damagedServed, recoveredServed)))
  const gainVal = Math.max(0, Math.round(recoveredServed - damagedServed))
  const exactGain = Math.max(0, recoveredServed - damagedServed)
  const lossVal = Math.max(0, baselineServed - damagedServed)
  const unrecoveredGap = Math.max(0, Math.round(baselineServed - recoveredServed))
  const recoveryPct = recoveryRatio !== null && recoveryRatio !== undefined && Number.isFinite(recoveryRatio)
    ? recoveryRatio * 100
    : lossVal > 0.5
      ? (exactGain / lossVal) * 100
      : null

  const baselineRows = useMemo(
    () => pickUtilizationRows(layers, ['shelter_utilization_baseline']),
    [layers],
  )
  const damagedRows = useMemo(
    () => pickUtilizationRows(layers, ['shelter_utilization_damaged']),
    [layers],
  )
  const recoveredRows = useMemo(
    () => pickUtilizationRows(layers, ['shelter_utilization_recovered', 'shelter_utilization']),
    [layers],
  )

  const statusCounts = useMemo(() => {
    const rowById = new Map(recoveredRows.map((r) => [r.shelter_id, r]))
    const allIds = new Set<string>([
      ...mergedShelters.map((s) => s.shelter_id),
      ...recoveredRows.map((r) => r.shelter_id),
      ...damagedIds,
      ...expandedIds,
    ])

    let expanded = 0
    let full = 0
    let high = 0
    let spare = 0
    let disabled = 0

    for (const id of allIds) {
      const r = rowById.get(id)
      const s = shelterById.get(id)
      const fb = !s ? resolveVirtualShelterFallback(id) : null
      const rowCap = num(r?.capacity_persons)
      const fallbackCap = s?.capacity ?? fb?.capacity ?? 0
      const load = num(r?.load_persons) ?? 0
      const isDisabled = damagedSet.has(id)
        || (typeof r?.status === 'string' && /disabled|damaged/i.test(r.status))
        || (rowCap !== null && rowCap <= 0 && fallbackCap > 0 && load <= 0)

      if (isDisabled) {
        disabled += 1
        continue
      }
      if (expandedSet.has(id)) {
        expanded += 1
        continue
      }
      if (!r) {
        spare += 1
        continue
      }
      const cap = rowCap !== null && rowCap > 0 ? rowCap : fallbackCap
      const rawUtil = num(r.utilization)
      const utilPct = rawUtil !== null ? rawUtil * 100 : cap > 0 ? (load / cap) * 100 : 0
      if (utilPct >= 99.5) full += 1
      else if (utilPct >= 80) high += 1
      else spare += 1
    }

    return {
      hasRows: recoveredRows.length > 0,
      total: allIds.size,
      expanded,
      full,
      high,
      spare,
      disabled,
    }
  }, [damagedIds, damagedSet, expandedIds, expandedSet, mergedShelters, recoveredRows, shelterById])

  // Real multi-site impact & absorption breakdown from baseline / damaged / recovered utilization layers
  const impactAnalysis = useMemo<{ isSiteLevel: boolean; rows: SiteImpactRow[] }>(() => {
    const baseMap = new Map(baselineRows.map((r) => [r.shelter_id, r]))
    const dmgMap = new Map(damagedRows.map((r) => [r.shelter_id, r]))
    const recMap = new Map(recoveredRows.map((r) => [r.shelter_id, r]))

    const hasTriLayers = baselineRows.length > 0 && damagedRows.length > 0 && recoveredRows.length > 0
    if (hasTriLayers) {
      const lossRows: SiteImpactRow[] = []
      const seenLoss = new Set<string>()
      for (const id of damagedIds) {
        if (seenLoss.has(id)) continue
        seenLoss.add(id)
        const bLoad = num(baseMap.get(id)?.load_persons) ?? 0
        const dLoad = num(dmgMap.get(id)?.load_persons) ?? 0
        const lost = Math.max(0, Math.round(bLoad - dLoad))
        const fullName = shelterById.get(id)?.name ?? resolveVirtualShelterFallback(id)?.name ?? id
        if (lost > 0) {
          lossRows.push({
            id,
            fullName,
            shortName: compactLabel(fullName, 6),
            magnitude: lost,
            kind: 'loss',
            detail: `灾前承载 ${intFmt.format(Math.round(bLoad))} 人 → 停用归零`,
          })
        }
      }
      lossRows.sort((a, b) => b.magnitude - a.magnitude)
      const topLosses = lossRows.slice(0, 3)

      const gainRows: SiteImpactRow[] = []
      const gainIds = new Set<string>([...expandedIds, ...recMap.keys()])
      for (const id of gainIds) {
        if (damagedSet.has(id)) continue
        const dLoad = num(dmgMap.get(id)?.load_persons) ?? 0
        const rLoad = num(recMap.get(id)?.load_persons) ?? 0
        const deltaGain = Math.round(rLoad - dLoad)
        if (deltaGain <= 0) continue
        const fullName = shelterById.get(id)?.name ?? resolveVirtualShelterFallback(id)?.name ?? id
        gainRows.push({
          id,
          fullName,
          shortName: compactLabel(fullName, 6),
          magnitude: deltaGain,
          kind: 'gain',
          detail: `受灾后 ${intFmt.format(Math.round(dLoad))} 人 → 恢复后 ${intFmt.format(Math.round(rLoad))} 人`,
        })
      }
      gainRows.sort((a, b) => {
        const aExp = a.id && expandedSet.has(a.id) ? 0 : 1
        const bExp = b.id && expandedSet.has(b.id) ? 0 : 1
        return (aExp - bExp) || (b.magnitude - a.magnitude)
      })
      const maxGains = Math.max(2, 6 - topLosses.length)
      const topGains = gainRows.slice(0, maxGains)

      const combined = [...topLosses, ...topGains]
      if (combined.length > 0) {
        return { isSiteLevel: true, rows: combined }
      }
    }

    // Honest system-level summary fallback when per-shelter tri-state layers are absent
    const fallbackRows: SiteImpactRow[] = []
    if (lossVal > 0.5) {
      fallbackRows.push({
        id: null,
        fullName: '受灾净减员',
        shortName: '受灾净减员',
        magnitude: Math.round(lossVal),
        kind: 'loss',
        detail: `灾前 ${intFmt.format(Math.round(baselineServed))} 人 → 受灾后 ${intFmt.format(Math.round(damagedServed))} 人`,
      })
    }
    if (gainVal > 0) {
      fallbackRows.push({
        id: null,
        fullName: '恢复净增量',
        shortName: '恢复净增量',
        magnitude: gainVal,
        kind: 'gain',
        detail: `受灾后 ${intFmt.format(Math.round(damagedServed))} 人 → 恢复后 ${intFmt.format(Math.round(recoveredServed))} 人`,
      })
    }
    return { isSiteLevel: false, rows: fallbackRows }
  }, [
    baselineRows,
    baselineServed,
    damagedIds,
    damagedRows,
    damagedServed,
    damagedSet,
    expandedIds,
    expandedSet,
    gainVal,
    lossVal,
    recoveredRows,
    recoveredServed,
    shelterById,
  ])

  const chartKey = [
    keptVal,
    gainVal,
    unrecoveredGap,
    statusCounts.hasRows ? 1 : 0,
    statusCounts.expanded,
    statusCounts.full,
    statusCounts.high,
    statusCounts.spare,
    statusCounts.disabled,
  ].join('|')

  const donutOption = useMemo(() => {
    const outerData = [
      {
        name: '存量场所承接',
        value: keptVal,
        itemStyle: { color: '#475569' },
      },
      ...(gainVal > 0
        ? [{
            name: '扩容新增安置',
            value: gainVal,
            itemStyle: {
              color: PINE,
              shadowColor: 'rgba(14, 122, 101, 0.34)',
              shadowBlur: 8,
            },
          }]
        : []),
      ...(unrecoveredGap > 0
        ? [{
            name: '受灾未挽回缺口',
            value: unrecoveredGap,
            itemStyle: {
              color: 'rgba(217, 71, 43, 0.18)',
              borderColor: 'rgba(217, 71, 43, 0.56)',
              borderWidth: 1.2,
            },
          }]
        : []),
    ].filter((d) => d.value > 0)

    const innerData = statusCounts.hasRows
      ? [
          { name: '扩容运行', value: statusCounts.expanded, itemStyle: { color: PINE } },
          { name: '存量满载', value: statusCounts.full, itemStyle: { color: SLATE_FULL } },
          { name: '高负荷紧张', value: statusCounts.high, itemStyle: { color: OCHRE } },
          { name: '尚有余量', value: statusCounts.spare, itemStyle: { color: TEAL } },
          { name: '受灾停用', value: statusCounts.disabled, itemStyle: { color: VERMILION } },
        ].filter((d) => d.value > 0)
      : []

    const series: Array<Record<string, unknown>> = []
    if (innerData.length > 0) {
      series.push({
        name: '场所状态',
        type: 'pie',
        radius: ['50%', '61%'],
        center: ['50%', '50%'],
        avoidLabelOverlap: true,
        itemStyle: { borderColor: '#FFFFFF', borderWidth: 1.6, borderRadius: 2.5 },
        label: { show: false },
        labelLine: { show: false },
        data: innerData,
      })
    }
    series.push({
      name: '安置构成',
      type: 'pie',
      radius: innerData.length > 0 ? ['69%', '88%'] : ['60%', '84%'],
      center: ['50%', '50%'],
      avoidLabelOverlap: true,
      itemStyle: { borderColor: '#FFFFFF', borderWidth: 1.8, borderRadius: 4 },
      label: { show: false },
      labelLine: { show: false },
      data: outerData,
    })

    return {
      animationDuration: 520,
      animationEasing: 'cubicOut',
      tooltip: {
        ...TOOLTIP_CHROME,
        trigger: 'item',
        formatter: (p: { seriesName: string; name: string; value: number; percent: number }) => {
          const unit = p.seriesName === '场所状态' ? '处' : '人'
          return `<strong>${p.name}</strong><br/>${p.seriesName}：<b style="font-family:${NUM_FONT}">${intFmt.format(p.value)}</b> ${unit}（${p.percent.toFixed(1)}%）`
        },
      },
      series,
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chartKey])

  const impactRowsRev = useMemo(() => [...impactAnalysis.rows].reverse(), [impactAnalysis.rows])
  const impactKey = impactRowsRev.map((r) => `${r.id ?? r.shortName}:${r.kind}:${r.magnitude}`).join('|')

  const impactOption = useMemo(() => {
    const maxMag = Math.max(...impactRowsRev.map((r) => r.magnitude), 100)
    const axis = niceAxisMax(maxMag, 3)
    const barW = impactRowsRev.length >= 6 ? 10 : impactRowsRev.length === 5 ? 11 : impactRowsRev.length === 4 ? 13 : 15
    return {
      animationDuration: 480,
      animationEasing: 'cubicOut',
      tooltip: {
        ...TOOLTIP_CHROME,
        trigger: 'axis',
        axisPointer: { type: 'shadow', shadowStyle: { color: 'rgba(15, 23, 42, 0.04)' } },
        formatter: (params: Array<{ dataIndex: number }>) => {
          const idx = params[0]?.dataIndex
          const item = idx !== undefined ? impactRowsRev[idx] : undefined
          if (!item) return ''
          const sign = item.kind === 'loss' ? '−' : '+'
          const tone = item.kind === 'loss' ? VERMILION : PINE
          const hint = item.id && onLocateShelter ? `<br/><span style="color:${INK_3};font-size:11px">点击柱条在 3D 地图定位</span>` : ''
          return `<strong>${escapeHtml(item.fullName)}</strong><br/>负荷变化：<b style="font-family:${NUM_FONT};color:${tone}">${sign}${intFmt.format(item.magnitude)}</b> 人<br/>${escapeHtml(item.detail)}${hint}`
        },
      },
      grid: { left: 4, right: 54, top: 4, bottom: 16, containLabel: true },
      xAxis: {
        type: 'value',
        min: 0,
        max: axis.max,
        interval: axis.interval,
        axisLine: { show: false },
        axisTick: { show: false },
        splitLine: { lineStyle: { color: GRIDLINE, type: 'dashed' } },
        axisLabel: {
          color: INK_3,
          fontSize: 10,
          fontFamily: NUM_FONT,
          formatter: (v: number) => (v >= 1000 ? `${(v / 1000).toFixed(v % 1000 === 0 ? 0 : 1)}k` : String(v)),
        },
      },
      yAxis: {
        type: 'category',
        data: impactRowsRev.map((r) => r.shortName),
        axisTick: { show: false },
        axisLine: { lineStyle: { color: HAIRLINE } },
        axisLabel: {
          color: INK_2,
          fontSize: 11,
          fontWeight: 600,
          fontFamily: UI_FONT,
        },
      },
      series: [{
        type: 'bar',
        barWidth: barW,
        cursor: onLocateShelter && impactAnalysis.isSiteLevel ? 'pointer' : 'default',
        data: impactRowsRev.map((r) => ({
          value: r.magnitude,
          kind: r.kind,
          itemStyle: {
            color: r.kind === 'loss'
              ? {
                  type: 'linear',
                  x: 0,
                  y: 0,
                  x2: 1,
                  y2: 0,
                  colorStops: [
                    { offset: 0, color: VERMILION },
                    { offset: 1, color: '#F06A4E' },
                  ],
                }
              : {
                  type: 'linear',
                  x: 0,
                  y: 0,
                  x2: 1,
                  y2: 0,
                  colorStops: [
                    { offset: 0, color: PINE },
                    { offset: 1, color: PINE_LIGHT },
                  ],
                },
            borderRadius: [0, 4, 4, 0],
          },
          label: {
            show: true,
            position: 'right',
            distance: 6,
            color: r.kind === 'loss' ? '#BD361D' : PINE_DEEP,
            fontSize: 11,
            fontWeight: 700,
            fontFamily: NUM_FONT,
            formatter: () => `${r.kind === 'loss' ? '−' : '+'}${intFmt.format(r.magnitude)}`,
          },
        })),
      }],
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [impactKey, impactAnalysis.isSiteLevel, Boolean(onLocateShelter)])

  const handleImpactClick = useCallback(
    (params: Record<string, unknown>) => {
      if (!onLocateShelter) return
      const idx = typeof params.dataIndex === 'number' ? params.dataIndex : -1
      const item = impactRowsRev[idx]
      if (item?.id) onLocateShelter(item.id)
    },
    [impactRowsRev, onLocateShelter],
  )

  const centerMain = recoveryPct !== null
    ? `${dec1Fmt.format(recoveryPct)}%`
    : intFmt.format(Math.round(recoveredServed))
  const centerSub = recoveryPct !== null
    ? recoveryPct >= 100
      ? '完全挽回'
      : '挽回损失'
    : '恢复安置'

  const statusDenom = Math.max(1, statusCounts.total)

  return (
    <section className="rp-card vz-card vz-structure-card" aria-label="全区避难场所承载与恢复结构">
      <div className="vz-card-head">
        <div>
          <h3>全区承载与恢复结构</h3>
          <p>{impactAnalysis.isSiteLevel ? '恢复后安置构成与重点场所负荷增减' : '恢复后安置构成与受灾恢复净变化'}</p>
        </div>
        <span className="rp-pill num">{statusCounts.total} 处场所</span>
      </div>

      {/* Left-Right Dual Visual eliminating horizontal whitespace */}
      <div className="vz-structure-split">
        <div className="vz-structure-left">
          <div className="vz-donut-wrap">
            <ResponsiveEChart option={donutOption} height={144} />
            <div className="vz-donut-center is-compact-dual" aria-hidden="true">
              <strong className="num vz-tone-pine">{centerMain}</strong>
              <span>{centerSub}</span>
            </div>
          </div>

          <div className="vz-struct-legend">
            <div className="vz-struct-leg-item">
              <span><i style={{ background: '#475569' }} />存量</span>
              <b className="num">{intFmt.format(keptVal)}</b>
            </div>
            <div className="vz-struct-leg-item">
              <span><i style={{ background: PINE }} />新增</span>
              <b className="num vz-tone-pine">+{intFmt.format(gainVal)}</b>
            </div>
            {unrecoveredGap > 0 && (
              <div className="vz-struct-leg-item">
                <span><i style={{ background: VERMILION }} />缺口</span>
                <b className="num vz-tone-damage">{intFmt.format(unrecoveredGap)}</b>
              </div>
            )}
          </div>
        </div>

        <div className="vz-structure-right" aria-label="受灾停用缺口与扩容承接对比">
          <div className="vz-impact-head">
            <strong>{impactAnalysis.isSiteLevel ? '停用缺口 vs 扩容承接' : '受灾减员 vs 恢复净增'}</strong>
            <div className="vz-impact-dots">
              <span><i style={{ background: VERMILION }} />停用</span>
              <span><i style={{ background: PINE }} />承接</span>
            </div>
          </div>

          {impactRowsRev.length > 0 ? (
            <ResponsiveEChart
              option={impactOption}
              height={164}
              onClick={onLocateShelter && impactAnalysis.isSiteLevel ? handleImpactClick : undefined}
            />
          ) : (
            <div className="vz-empty-chart-box is-compact">
              <p>暂无站点负荷变化记录</p>
            </div>
          )}
        </div>
      </div>

      {/* Bottom full-width 25-shelter operational status strip */}
      <div className="vz-status-strip-block is-compact">
        <div className="vz-stacked-bar" role="img" aria-label="全区场所运行状态比例">
          {statusCounts.expanded > 0 && (
            <span
              style={{ width: `${(statusCounts.expanded / statusDenom) * 100}%`, background: PINE }}
              title={`扩容运行：${statusCounts.expanded} 处`}
            />
          )}
          {statusCounts.full > 0 && (
            <span
              style={{ width: `${(statusCounts.full / statusDenom) * 100}%`, background: SLATE_FULL }}
              title={`存量满载：${statusCounts.full} 处`}
            />
          )}
          {statusCounts.high > 0 && (
            <span
              style={{ width: `${(statusCounts.high / statusDenom) * 100}%`, background: OCHRE }}
              title={`紧张：${statusCounts.high} 处`}
            />
          )}
          {statusCounts.spare > 0 && (
            <span
              style={{ width: `${(statusCounts.spare / statusDenom) * 100}%`, background: TEAL }}
              title={`有余量：${statusCounts.spare} 处`}
            />
          )}
          {statusCounts.disabled > 0 && (
            <span
              style={{ width: `${(statusCounts.disabled / statusDenom) * 100}%`, background: VERMILION }}
              title={`受灾停用：${statusCounts.disabled} 处`}
            />
          )}
        </div>

        <div className="vz-status-counts is-compact">
          {statusCounts.expanded > 0 && (
            <span><i style={{ background: PINE }} />扩容 <b className="num">{statusCounts.expanded}</b></span>
          )}
          {statusCounts.hasRows && statusCounts.full > 0 && (
            <span><i style={{ background: SLATE_FULL }} />满载 <b className="num">{statusCounts.full}</b></span>
          )}
          {statusCounts.hasRows && statusCounts.high > 0 && (
            <span><i style={{ background: OCHRE }} />紧张 <b className="num">{statusCounts.high}</b></span>
          )}
          {statusCounts.spare > 0 && (
            <span><i style={{ background: TEAL }} />{statusCounts.hasRows ? '余量' : '开放'} <b className="num">{statusCounts.spare}</b></span>
          )}
          {statusCounts.disabled > 0 && (
            <span><i style={{ background: VERMILION }} />停用 <b className="num">{statusCounts.disabled}</b></span>
          )}
        </div>
      </div>
    </section>
  )
}

/* ==================== 5. ExpansionLeapChart ==================== */
export function ExpansionLeapChart({
  selected,
  unselectedCandidates,
  totalCost,
  budget,
  onLocateShelter,
}: ExpansionLeapChartProps) {
  const displayedSelected = useMemo(() => selected.slice(0, 5), [selected])
  const selectedShelterIds = useMemo(() => new Set(selected.map((s) => s.id)), [selected])

  // Prioritize unselected candidates (showing alternative tiers on selected sites or highest-cap unselected) up to 6 total bars
  const unselected = useMemo(() => {
    const maxUnselected = Math.max(1, Math.min(2, 6 - displayedSelected.length))
    return [...(unselectedCandidates ?? [])]
      .sort((a, b) => {
        const aAltTier = selectedShelterIds.has(a.id) ? 0 : 1
        const bAltTier = selectedShelterIds.has(b.id) ? 0 : 1
        return (b.addedCap - a.addedCap) || (aAltTier - bAltTier)
      })
      .slice(0, maxUnselected)
  }, [displayedSelected.length, selectedShelterIds, unselectedCandidates])

  const combinedRows = useMemo(() => {
    const rows = [
      ...displayedSelected.map((item) => ({ ...item, isSelected: true })),
      ...unselected.map((item) => ({ ...item, isSelected: false })),
    ]
    return rows.reverse() // top-down visual order in horizontal bar chart
  }, [displayedSelected, unselected])

  const totalAdded = useMemo(
    () => selected.reduce((sum, item) => sum + Math.max(0, item.addedCap), 0),
    [selected],
  )
  const computedCost = useMemo(
    () => selected.reduce((sum, item) => sum + Math.max(0, item.cost), 0),
    [selected],
  )
  const displayCost = totalCost ?? (selected.length > 0 ? computedCost : null)
  const hasTierLabels = useMemo(
    () => combinedRows.some((r) => Boolean(r.tierLabel || r.tier)),
    [combinedRows],
  )

  const leapKey = combinedRows
    .map((r) => `${r.optionId ?? r.id}:${r.baseCap}:${r.addedCap}:${r.cost}:${r.tierLabel ?? r.tier ?? ''}:${r.isSelected ? 1 : 0}`)
    .join('|')

  const leapOption = useMemo(() => {
    const maxTotal = Math.max(...combinedRows.map((r) => r.baseCap + r.addedCap), 100)
    const axis = niceAxisMax(maxTotal, 3)
    const barW = combinedRows.length >= 5 ? 11 : combinedRows.length === 4 ? 13 : 15
    return {
      animationDuration: 500,
      animationEasing: 'cubicOut',
      tooltip: {
        ...TOOLTIP_CHROME,
        trigger: 'axis',
        axisPointer: { type: 'shadow', shadowStyle: { color: 'rgba(14, 122, 101, 0.05)' } },
        formatter: (params: Array<{ dataIndex: number }>) => {
          const idx = params[0]?.dataIndex
          const item = idx !== undefined ? combinedRows[idx] : undefined
          if (!item) return ''
          const afterCap = item.baseCap + item.addedCap
          const tierTag = item.tierLabel ? ` · ${item.tierLabel}` : item.tier ? ` · ${item.tier === 1 ? 'Ⅰ档' : 'Ⅱ档'}` : ''
          if (item.isSelected) {
            return `<strong>${escapeHtml(item.name)}${escapeHtml(tierTag)}</strong> <span style="color:${PINE};font-weight:700">[已选扩容]</span><br/>原容量：<b style="font-family:${NUM_FONT}">${intFmt.format(item.baseCap)}</b> 人 → 恢复后：<b style="font-family:${NUM_FONT};color:${PINE}">${intFmt.format(afterCap)}</b> 人<br/>新增扩容：<b style="font-family:${NUM_FONT};color:${PINE}">+${intFmt.format(item.addedCap)}</b> 人 · 成本 <b style="font-family:${NUM_FONT}">${item.cost}</b> 单位`
          }
          return `<strong>${escapeHtml(item.name)}${escapeHtml(tierTag)}</strong> <span style="color:${INK_3}">[候选未选]</span><br/>原容量：<b style="font-family:${NUM_FONT}">${intFmt.format(item.baseCap)}</b> 人 · 拟扩容 <b style="font-family:${NUM_FONT}">+${intFmt.format(item.addedCap)}</b> 人<br/>需成本：<b style="font-family:${NUM_FONT}">${item.cost}</b> 单位（组合寻优未纳入）`
        },
      },
      grid: { left: 4, right: 124, top: 4, bottom: 16, containLabel: true },
      xAxis: {
        type: 'value',
        min: 0,
        max: axis.max,
        interval: axis.interval,
        axisLine: { show: false },
        axisTick: { show: false },
        splitLine: { lineStyle: { color: GRIDLINE, type: 'dashed' } },
        axisLabel: {
          color: INK_3,
          fontSize: 10,
          fontFamily: NUM_FONT,
          formatter: (v: number) => intFmt.format(v),
        },
      },
      yAxis: {
        type: 'category',
        data: combinedRows.map((r) => {
          const t = formatTierShort(r.tierLabel, r.tier)
          return t ? `${shortSlotName(r.name, 5)}·${t}档` : compactLabel(r.name, 6)
        }),
        axisTick: { show: false },
        axisLine: { lineStyle: { color: HAIRLINE } },
        axisLabel: {
          color: INK_2,
          fontSize: 11,
          fontWeight: 600,
          fontFamily: UI_FONT,
        },
      },
      series: [
        {
          name: '原容量',
          type: 'bar',
          stack: 'cap',
          barWidth: barW,
          cursor: 'pointer',
          data: combinedRows.map((r) => ({
            value: Math.max(0, r.baseCap),
            itemStyle: {
              color: r.isSelected ? SLATE_MID : 'rgba(148, 163, 184, 0.45)',
              borderRadius: r.addedCap > 0 ? [4, 0, 0, 4] : [4, 4, 4, 4],
            },
          })),
        },
        {
          name: '新增扩容',
          type: 'bar',
          stack: 'cap',
          barWidth: barW,
          cursor: 'pointer',
          data: combinedRows.map((r) => ({
            value: Math.max(0, r.addedCap),
            cost: r.cost,
            isSelected: r.isSelected,
            afterCap: r.baseCap + r.addedCap,
            itemStyle: r.isSelected
              ? {
                  color: {
                    type: 'linear',
                    x: 0,
                    y: 0,
                    x2: 1,
                    y2: 0,
                    colorStops: [
                      { offset: 0, color: PINE },
                      { offset: 1, color: PINE_LIGHT },
                    ],
                  },
                  borderRadius: [0, 5, 5, 0],
                }
              : {
                  color: 'rgba(148, 163, 184, 0.14)',
                  borderColor: '#94A3B8',
                  borderWidth: 1.3,
                  borderType: 'dashed',
                  borderRadius: [0, 5, 5, 0],
                },
            label: {
              show: true,
              position: 'right',
              distance: 6,
              formatter: () =>
                r.isSelected
                  ? `{tot|${intFmt.format(r.baseCap + r.addedCap)}人} {gain|(+${intFmt.format(r.addedCap)}·成本${r.cost})}`
                  : `{muted|未选 · 成本${r.cost}}`,
              rich: {
                tot: {
                  color: INK,
                  fontSize: 11,
                  fontWeight: 700,
                  fontFamily: NUM_FONT,
                },
                gain: {
                  color: PINE_DEEP,
                  fontSize: 10,
                  fontWeight: 700,
                  fontFamily: NUM_FONT,
                },
                muted: {
                  color: INK_3,
                  fontSize: 10.5,
                  fontWeight: 600,
                  fontFamily: NUM_FONT,
                },
              },
            },
          })),
        },
      ],
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [leapKey])

  const handleLeapClick = useCallback(
    (params: Record<string, unknown>) => {
      const idx = typeof params.dataIndex === 'number' ? params.dataIndex : -1
      const item = combinedRows[idx]
      if (item) onLocateShelter(item.id)
    },
    [combinedRows, onLocateShelter],
  )

  const isMultiChips = selected.length >= 3
  const chartHeight = combinedRows.length >= 5 ? 150 : combinedRows.length === 4 ? 140 : 128

  return (
    <section className="rp-card vz-card vz-leap-card" aria-label="扩容容量跃升与候选清单">
      <div>
        <div className="vz-card-head">
          <div>
            <h3>扩容容量跃升</h3>
            <p>
              {hasTierLabels
                ? '多档位原容量 + 扩容跃升（含未选对照）'
                : `原容量 + 新增扩容${unselected.length > 0 ? '（含未选候选对照）' : ''}`}
            </p>
          </div>
          {displayCost !== null && (
            <span className="rp-pill tone-pine num">
              成本 {displayCost}{budget !== null ? ` / ${budget}` : ''} 单位
            </span>
          )}
        </div>

        {combinedRows.length > 0 ? (
          <ResponsiveEChart
            option={leapOption}
            height={chartHeight}
            onClick={handleLeapClick}
          />
        ) : (
          <div className="vz-empty-chart-box is-compact">
            <p>当前预算内没有可选的扩容项目。</p>
          </div>
        )}
      </div>

      {selected.length > 0 && (
        <div className="vz-leap-foot">
          <div className="vz-leap-summary">
            <div className="vz-swatches">
              <span><i style={{ background: SLATE_MID }} />原容量</span>
              <span><i style={{ background: PINE }} />扩容新增</span>
              {unselected.length > 0 && (
                <span><i className="is-ghost" />未选候选</span>
              )}
            </div>
            <strong className="num vz-tone-pine">合计 +{intFmt.format(totalAdded)} 人</strong>
          </div>

          <div
            className={`vz-jump-chips ${isMultiChips ? 'is-multi' : ''}`}
            aria-label="选中扩容场所快捷定位"
          >
            {selected.map((item) => {
              const tierShort = formatTierShort(item.tierLabel, item.tier)
              const isTier2 = tierShort === 'Ⅱ' || item.tier === 2
              const chipKey = item.optionId ?? `${item.id}-${item.cost}-${item.addedCap}`
              const visibleName = isMultiChips ? shortSlotName(item.name, 5) : item.name
              return (
                <button
                  key={chipKey}
                  type="button"
                  className="vz-jump-chip"
                  onClick={() => onLocateShelter(item.id)}
                  title={`在 3D 地图定位 ${item.name}${tierShort ? `（${tierShort}档 · +${intFmt.format(item.addedCap)}人 · 成本${item.cost}）` : ''}`}
                >
                  <MapPin size={11} className="vz-jump-pin" aria-hidden="true" />
                  <span className="vz-jump-name">{visibleName}</span>
                  {isMultiChips && visibleName !== item.name && (
                    <span className="rp-sr-only">{item.name}</span>
                  )}
                  {tierShort && (
                    <span className={`vz-tier-badge ${isTier2 ? 'is-tier2' : ''}`}>
                      {tierShort}档
                    </span>
                  )}
                  <span className="vz-jump-meta num">
                    {isMultiChips
                      ? `+${intFmt.format(item.addedCap)}`
                      : `+${intFmt.format(item.addedCap)}人 · 成本${item.cost}`}
                  </span>
                  <span className="vz-jump-arrow-pill" aria-hidden="true">
                    <ArrowUpRight size={11} />
                  </span>
                </button>
              )
            })}
          </div>
        </div>
      )}
    </section>
  )
}

/* ==================== 6. GreenfieldPlanDashboard (Round 7) ==================== */
export function GreenfieldPlanDashboard({
  region,
  turn,
  greenfield,
  conditionsLabel,
  onOpenEvidence,
  onGoPlan,
  onLocateSite,
  headerExtra,
  onRollbackStage,
}: GreenfieldPlanDashboardProps) {
  const baseCovPct = Number((greenfield.baseline_coverage_ratio * 100).toFixed(1))
  const finalCovPct = Number((greenfield.final_coverage_ratio * 100).toFixed(1))
  const maxReachPct = Number((greenfield.max_reachable_coverage_ratio * 100).toFixed(1))
  const newUtilPct = Number((greenfield.new_capacity_utilization * 100).toFixed(1))
  const costSavedPct = Number((greenfield.cost_saved_ratio * 100).toFixed(1))
  const addedServed = Math.max(0, Math.round(greenfield.added_served_demand))
  const finalServed = Math.max(0, Math.round(greenfield.final_served_demand))
  const baseServed = Math.max(0, Math.round(greenfield.baseline_served_demand))
  const totalDemand = Math.max(0, Math.round(greenfield.total_demand))
  const walkMinStr = greenfield.weighted_walk_time_min !== null && Number.isFinite(greenfield.weighted_walk_time_min)
    ? dec1Fmt.format(greenfield.weighted_walk_time_min)
    : null
  const modeBadge = formatFacilityModeBadge(greenfield.facility_mode)

  // Chart A: Pareto frontier (cost_units vs coverage_ratio %)
  const paretoData = useMemo(() => {
    const raw = (greenfield.pareto_curve ?? [])
      .filter((pt) => Number.isFinite(pt.cost_units) && Number.isFinite(pt.coverage_ratio))
      .map((pt) => ({
        targetRatio: pt.target_ratio,
        covPct: Number((pt.coverage_ratio * 100).toFixed(1)),
        served: Math.round(pt.served_demand),
        cost: Number(pt.cost_units),
        newSites: pt.new_sites,
        perm: pt.permanent_count,
        temp: pt.temporary_count,
      }))
      .sort((a, b) => (a.cost - b.cost) || (a.covPct - b.covPct))

    const currentPt = {
      targetRatio: greenfield.target_coverage_ratio,
      covPct: finalCovPct,
      served: finalServed,
      cost: Number(greenfield.total_cost_units),
      newSites: greenfield.total_new_sites,
      perm: greenfield.permanent_count,
      temp: greenfield.temporary_count,
    }

    const pts = raw.length > 0
      ? [...raw]
      : [
          {
            targetRatio: greenfield.baseline_coverage_ratio,
            covPct: baseCovPct,
            served: baseServed,
            cost: 0,
            newSites: 0,
            perm: 0,
            temp: 0,
          },
          ...(currentPt.cost > 0 || Math.abs(currentPt.covPct - baseCovPct) > 0.05 ? [currentPt] : []),
        ]

    const nearCurrent = pts.some(
      (p) => Math.abs(p.cost - currentPt.cost) <= 0.5 && Math.abs(p.covPct - currentPt.covPct) <= 0.8,
    )
    if (!nearCurrent) {
      pts.push(currentPt)
      pts.sort((a, b) => (a.cost - b.cost) || (a.covPct - b.covPct))
    }

    // Deduplicate identical (cost, covPct) points keeping highest served
    const deduped: typeof pts = []
    for (const p of pts) {
      const prev = deduped[deduped.length - 1]
      if (prev && Math.abs(prev.cost - p.cost) < 0.01 && Math.abs(prev.covPct - p.covPct) < 0.05) {
        if (p.served > prev.served) deduped[deduped.length - 1] = p
      } else {
        deduped.push(p)
      }
    }

    const nextHigher = deduped.find((p) => p.covPct > currentPt.covPct + 1.5 && p.cost > currentPt.cost)
    return { points: deduped, current: currentPt, nextHigher }
  }, [
    baseCovPct,
    baseServed,
    finalCovPct,
    finalServed,
    greenfield.baseline_coverage_ratio,
    greenfield.pareto_curve,
    greenfield.permanent_count,
    greenfield.target_coverage_ratio,
    greenfield.temporary_count,
    greenfield.total_cost_units,
    greenfield.total_new_sites,
  ])

  const paretoKey = paretoData.points
    .map((p) => `${p.cost}:${p.covPct}:${p.newSites}:${p.perm}:${p.temp}`)
    .join('|')
    + `::cur=${paretoData.current.cost}:${paretoData.current.covPct}:max=${maxReachPct}`

  const paretoOption = useMemo(() => {
    const maxCostVal = Math.max(
      10,
      paretoData.current.cost,
      ...paretoData.points.map((p) => p.cost),
    )
    const { max: xMax, interval: xInterval } = niceAxisMax(maxCostVal, 4)
    const curRatioX = xMax > 0 ? paretoData.current.cost / xMax : 0.5
    const curLabelPos = curRatioX <= 0.34
      ? 'right'
      : paretoData.current.covPct >= 74 || curRatioX >= 0.62
        ? 'left'
        : 'top'

    const lineCoords = paretoData.points.map((p) => ({
      value: [p.cost, p.covPct] as [number, number],
      meta: p,
    }))

    return {
      animationDuration: 520,
      animationEasing: 'cubicOut',
      grid: { top: 26, right: 18, bottom: 26, left: 40 },
      tooltip: {
        ...TOOLTIP_CHROME,
        trigger: 'item',
        formatter: (params: Record<string, unknown>) => {
          const dataObj = params.data as { meta?: typeof paretoData.current } | undefined
          const pt = dataObj?.meta ?? paretoData.current
          const isCur = Math.abs(pt.cost - paretoData.current.cost) <= 0.5
            && Math.abs(pt.covPct - paretoData.current.covPct) <= 0.8
          return (
            `<div style="font-weight:700;margin-bottom:4px;color:${INK}">`
            + `${isCur ? '当前选址方案' : pt.newSites === 0 ? '现状基线（未新建）' : `目标 ${Math.round(pt.targetRatio * 100)}% 帕累托档位`}</div>`
            + `<div>全区覆盖率：<b>${dec1Fmt.format(pt.covPct)}%</b>（${intFmt.format(pt.served)} 人）</div>`
            + `<div>建设总成本：<b>${formatCostUnits(pt.cost)}</b> 单位</div>`
            + `<div>拟建配置：<b>${pt.newSites}</b> 处（永久 ${pt.perm} · 临时 ${pt.temp}）</div>`
          )
        },
      },
      xAxis: {
        type: 'value',
        min: 0,
        max: xMax,
        interval: xInterval,
        axisLine: { lineStyle: { color: HAIRLINE } },
        axisTick: { show: false },
        splitLine: { show: false },
        axisLabel: {
          color: INK_3,
          fontSize: 10.5,
          fontFamily: NUM_FONT,
          formatter: (v: number) => formatCostUnits(v),
        },
      },
      yAxis: {
        type: 'value',
        min: 0,
        max: 100,
        interval: 25,
        axisLine: { show: false },
        axisTick: { show: false },
        splitLine: { lineStyle: { color: GRIDLINE, type: 'dashed' } },
        axisLabel: {
          color: INK_3,
          fontSize: 10.5,
          fontFamily: NUM_FONT,
          formatter: '{value}%',
        },
      },
      series: [
        {
          name: '帕累托前沿',
          type: 'line',
          smooth: 0.24,
          symbol: 'circle',
          symbolSize: 6.5,
          lineStyle: { width: 2.6, color: VTEMP },
          itemStyle: { color: '#FFFFFF', borderColor: VTEMP, borderWidth: 2 },
          areaStyle: {
            color: {
              type: 'linear',
              x: 0,
              y: 0,
              x2: 0,
              y2: 1,
              colorStops: [
                { offset: 0, color: 'rgba(2, 132, 199, 0.20)' },
                { offset: 1, color: 'rgba(2, 132, 199, 0.01)' },
              ],
            },
          },
          data: lineCoords,
          markLine: maxReachPct > 0 && maxReachPct <= 100
            ? {
                symbol: ['none', 'none'],
                silent: true,
                lineStyle: { color: SLATE_LIGHT, width: 1.15, type: 'dashed' },
                label: {
                  show: true,
                  position: 'insideStartTop',
                  distance: [2, 3],
                  formatter: `路网可达上限 ${dec1Fmt.format(maxReachPct)}%`,
                  color: INK_3,
                  fontSize: 10,
                  fontWeight: 600,
                  fontFamily: UI_FONT,
                },
                data: [{ yAxis: maxReachPct }],
              }
            : undefined,
        },
        {
          name: '当前方案',
          type: 'scatter',
          z: 6,
          symbol: 'circle',
          symbolSize: 11,
          itemStyle: {
            color: PINE,
            borderColor: '#FFFFFF',
            borderWidth: 2.5,
            shadowBlur: 10,
            shadowColor: 'rgba(14, 122, 101, 0.42)',
          },
          label: {
            show: true,
            position: curLabelPos,
            distance: 9,
            formatter: `当前 ${dec1Fmt.format(paretoData.current.covPct)}% · ${formatCostUnits(paretoData.current.cost)}单位`,
            color: PINE_DEEP,
            fontSize: 10.5,
            fontWeight: 700,
            fontFamily: NUM_FONT,
            backgroundColor: 'rgba(255, 255, 255, 0.94)',
            borderColor: 'rgba(14, 122, 101, 0.30)',
            borderWidth: 1,
            borderRadius: 999,
            padding: [3, 7],
            shadowBlur: 6,
            shadowColor: 'rgba(15, 23, 42, 0.08)',
          },
          data: [
            {
              value: [paretoData.current.cost, paretoData.current.covPct],
              meta: paretoData.current,
            },
          ],
        },
      ],
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [paretoKey])

  // Chart B: 3-facility capacity vs actual served (Existing, Proposed Permanent, Proposed Temporary)
  const facilityMix = useMemo(() => {
    const sites = greenfield.proposed_sites ?? []
    let shownPermServed = 0
    let shownTempServed = 0
    let shownPermCap = 0
    let shownTempCap = 0

    for (const s of sites) {
      if (s.facility_type === 'permanent') {
        shownPermServed += Math.max(0, s.served_persons)
        shownPermCap += Math.max(0, s.capacity_persons)
      } else {
        shownTempServed += Math.max(0, s.served_persons)
        shownTempCap += Math.max(0, s.capacity_persons)
      }
    }

    const permCap = greenfield.permanent_count > 0
      ? (sites.length >= greenfield.total_new_sites && shownPermCap > 0
          ? shownPermCap
          : greenfield.permanent_count * greenfield.permanent_unit_capacity)
      : 0
    const tempCap = greenfield.temporary_count > 0
      ? (sites.length >= greenfield.total_new_sites && shownTempCap > 0
          ? shownTempCap
          : greenfield.temporary_count * greenfield.temporary_unit_capacity)
      : 0

    let permServed = shownPermServed
    let tempServed = shownTempServed
    if (sites.length < greenfield.total_new_sites) {
      const remainderServed = Math.max(0, greenfield.new_served_demand - (shownPermServed + shownTempServed))
      const remPermCap = Math.max(0, permCap - shownPermCap)
      const remTempCap = Math.max(0, tempCap - shownTempCap)
      const remTotalCap = remPermCap + remTempCap
      if (remTotalCap > 0 && remainderServed > 0) {
        const addPerm = Math.min(Math.max(0, permCap - permServed), remainderServed * (remPermCap / remTotalCap))
        const addTemp = Math.min(Math.max(0, tempCap - tempServed), remainderServed - addPerm)
        permServed += addPerm
        tempServed += addTemp
      } else if (greenfield.permanent_count > 0 && greenfield.temporary_count === 0) {
        permServed = Math.min(permCap, greenfield.new_served_demand)
      } else if (greenfield.temporary_count > 0 && greenfield.permanent_count === 0) {
        tempServed = Math.min(tempCap, greenfield.new_served_demand)
      }
    }

    const existCap = Math.max(0, Math.round(greenfield.existing_total_capacity))
    const existServed = Math.max(0, Math.round(greenfield.existing_served_demand))
    const pCap = Math.max(0, Math.round(permCap))
    const pServed = Math.max(0, Math.round(permServed))
    const tCap = Math.max(0, Math.round(tempCap))
    const tServed = Math.max(0, Math.round(tempServed))

    return [
      {
        key: 'existing',
        label: '现状已建',
        count: greenfield.existing_active_count,
        cap: existCap,
        served: existServed,
        utilPct: existCap > 0 ? Math.min(100, (existServed / existCap) * 100) : 0,
        solid: '#475569',
        gradTop: '#64748B',
        tint: 'rgba(100, 116, 139, 0.15)',
        border: 'rgba(100, 116, 139, 0.65)',
        text: INK_2,
      },
      {
        key: 'permanent',
        label: '拟建永久',
        count: greenfield.permanent_count,
        cap: pCap,
        served: pServed,
        utilPct: pCap > 0 ? Math.min(100, (pServed / pCap) * 100) : 0,
        solid: VPERM,
        gradTop: VPERM_LIGHT,
        tint: 'rgba(109, 40, 217, 0.11)',
        border: 'rgba(109, 40, 217, 0.60)',
        text: VPERM_DEEP,
      },
      {
        key: 'temporary',
        label: '拟建临时',
        count: greenfield.temporary_count,
        cap: tCap,
        served: tServed,
        utilPct: tCap > 0 ? Math.min(100, (tServed / tCap) * 100) : 0,
        solid: VTEMP,
        gradTop: VTEMP_LIGHT,
        tint: 'rgba(2, 132, 199, 0.11)',
        border: 'rgba(2, 132, 199, 0.60)',
        text: VTEMP_DEEP,
      },
    ]
  }, [
    greenfield.existing_active_count,
    greenfield.existing_served_demand,
    greenfield.existing_total_capacity,
    greenfield.new_served_demand,
    greenfield.permanent_count,
    greenfield.permanent_unit_capacity,
    greenfield.proposed_sites,
    greenfield.temporary_count,
    greenfield.temporary_unit_capacity,
    greenfield.total_new_sites,
  ])

  const mixKey = facilityMix.map((m) => `${m.key}:${m.count}:${m.cap}:${m.served}`).join('|')

  const mixOption = useMemo(() => {
    const rawMax = Math.max(100, ...facilityMix.map((m) => Math.max(m.cap, m.served)))
    const { max: yMax, interval: yInterval } = niceAxisMax(rawMax, 3)

    return {
      animationDuration: 520,
      animationEasing: 'cubicOut',
      grid: { top: 28, right: 10, bottom: 32, left: 40 },
      tooltip: {
        ...TOOLTIP_CHROME,
        trigger: 'axis',
        axisPointer: { type: 'shadow', shadowStyle: { color: 'rgba(15, 23, 42, 0.04)' } },
        formatter: (params: unknown) => {
          const list = Array.isArray(params) ? params as Array<Record<string, unknown>> : []
          const idx = typeof list[0]?.dataIndex === 'number' ? list[0].dataIndex : -1
          const item = facilityMix[idx]
          if (!item) return ''
          return (
            `<div style="font-weight:700;margin-bottom:4px;color:${INK}">${item.label}（${item.count} 处）</div>`
            + `<div>有效容量：<b>${intFmt.format(item.cap)}</b> 人</div>`
            + `<div>实际承接：<b>${intFmt.format(item.served)}</b> 人</div>`
            + `<div>容量利用率：<b>${item.cap > 0 ? `${dec1Fmt.format(item.utilPct)}%` : '未配置'}</b></div>`
          )
        },
      },
      xAxis: {
        type: 'category',
        data: facilityMix.map((m) => `${m.label}\n${m.count}处`),
        axisLine: { lineStyle: { color: HAIRLINE } },
        axisTick: { show: false },
        axisLabel: {
          color: INK_2,
          fontSize: 10.5,
          fontWeight: 600,
          lineHeight: 14,
          fontFamily: UI_FONT,
          interval: 0,
        },
      },
      yAxis: {
        type: 'value',
        min: 0,
        max: yMax,
        interval: yInterval,
        axisLine: { show: false },
        axisTick: { show: false },
        splitLine: { lineStyle: { color: GRIDLINE, type: 'dashed' } },
        axisLabel: {
          color: INK_3,
          fontSize: 10,
          fontFamily: NUM_FONT,
          formatter: (v: number) => formatAxisPeople(v),
        },
      },
      series: [
        {
          name: '有效容量',
          type: 'bar',
          barMaxWidth: 20,
          barGap: '16%',
          data: facilityMix.map((m) => ({
            value: m.cap,
            itemStyle: {
              color: m.tint,
              borderColor: m.border,
              borderWidth: 1.25,
              borderType: m.key === 'existing' ? 'solid' : 'dashed',
              borderRadius: [5, 5, 0, 0],
            },
          })),
        },
        {
          name: '实际承接',
          type: 'bar',
          barMaxWidth: 20,
          data: facilityMix.map((m) => ({
            value: m.served,
            itemStyle: {
              borderRadius: [5, 5, 0, 0],
              color: {
                type: 'linear',
                x: 0,
                y: 1,
                x2: 0,
                y2: 0,
                colorStops: [
                  { offset: 0, color: m.solid },
                  { offset: 1, color: m.gradTop },
                ],
              },
            },
            label: {
              show: true,
              position: 'top',
              distance: 4,
              formatter: m.cap > 0 ? `${Math.round(m.utilPct)}%` : '—',
              color: m.cap > 0 ? m.text : INK_3,
              fontSize: 10.5,
              fontWeight: 700,
              fontFamily: NUM_FONT,
            },
          })),
        },
      ],
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mixKey])

  // Chart C: Top-8 proposed virtual shelters sorted by served_persons
  const topSites = useMemo(
    () =>
      [...(greenfield.proposed_sites ?? [])]
        .sort((a, b) => (b.served_persons - a.served_persons) || (b.capacity_persons - a.capacity_persons) || a.site_id.localeCompare(b.site_id))
        .slice(0, 8),
    [greenfield.proposed_sites],
  )
  const topSitesRev = useMemo(() => [...topSites].reverse(), [topSites])
  const topSitesServedSum = useMemo(
    () => topSites.reduce((acc, s) => acc + Math.max(0, s.served_persons), 0),
    [topSites],
  )
  const topSitesSharePct = greenfield.new_served_demand > 0
    ? Math.min(100, (topSitesServedSum / greenfield.new_served_demand) * 100)
    : 0

  const topSitesKey = topSitesRev
    .map((s) => `${s.site_id}:${s.facility_type}:${Math.round(s.served_persons)}:${Math.round(s.utilization * 100)}`)
    .join('|')

  const topSitesOption = useMemo(() => {
    const rawMax = Math.max(500, ...topSitesRev.map((s) => Math.max(s.served_persons, s.capacity_persons * 0.5)))
    const { max: xMax, interval: xInterval } = niceAxisMax(rawMax, 3)

    return {
      animationDuration: 520,
      animationEasing: 'cubicOut',
      grid: { top: 6, right: 98, bottom: 20, left: 82 },
      tooltip: {
        ...TOOLTIP_CHROME,
        trigger: 'axis',
        axisPointer: { type: 'shadow', shadowStyle: { color: 'rgba(2, 132, 199, 0.06)' } },
        formatter: (params: unknown) => {
          const list = Array.isArray(params) ? params as Array<Record<string, unknown>> : []
          const idx = typeof list[0]?.dataIndex === 'number' ? list[0].dataIndex : -1
          const site = topSitesRev[idx]
          if (!site) return ''
          const typeZh = site.facility_type === 'permanent' ? '拟建永久避难所' : '拟建临时避难所'
          const commLine = site.nearest_community ? `<div>临近片区：${escapeHtml(site.nearest_community)}</div>` : ''
          return (
            `<div style="font-weight:700;margin-bottom:4px;color:${INK}">${escapeHtml(site.name)}</div>`
            + `<div>类型：<b>${typeZh}</b></div>`
            + commLine
            + `<div>实际承接：<b>${intFmt.format(Math.round(site.served_persons))}</b> / ${intFmt.format(Math.round(site.capacity_persons))} 人（<b>${dec1Fmt.format(site.utilization * 100)}%</b>）</div>`
            + `<div>成本：<b>${formatCostUnits(site.cost_units)}</b> 单位 · 覆盖 <b>${intFmt.format(site.covered_nodes)}</b> 个网格</div>`
            + (onLocateSite ? `<div style="margin-top:4px;color:${site.facility_type === 'permanent' ? VPERM : VTEMP};font-weight:600">点击柱条定位 3D 虚拟柱体</div>` : '')
          )
        },
      },
      xAxis: {
        type: 'value',
        min: 0,
        max: xMax,
        interval: xInterval,
        axisLine: { show: false },
        axisTick: { show: false },
        splitLine: { lineStyle: { color: GRIDLINE, type: 'dashed' } },
        axisLabel: {
          color: INK_3,
          fontSize: 10,
          fontFamily: NUM_FONT,
          formatter: (v: number) => formatAxisPeople(v),
        },
      },
      yAxis: {
        type: 'category',
        data: topSitesRev.map((s) => compactSiteLabel(s.name, 8)),
        axisLine: { show: false },
        axisTick: { show: false },
        axisLabel: {
          color: INK_2,
          fontSize: 11,
          fontWeight: 600,
          fontFamily: UI_FONT,
        },
      },
      series: [
        {
          type: 'bar',
          barMaxWidth: 14,
          data: topSitesRev.map((site) => {
            const isPerm = site.facility_type === 'permanent'
            return {
              value: Math.round(site.served_persons),
              itemStyle: {
                borderRadius: [0, 6, 6, 0],
                color: {
                  type: 'linear',
                  x: 0,
                  y: 0,
                  x2: 1,
                  y2: 0,
                  colorStops: isPerm
                    ? [
                        { offset: 0, color: VPERM },
                        { offset: 1, color: VPERM_LIGHT },
                      ]
                    : [
                        { offset: 0, color: VTEMP },
                        { offset: 1, color: VTEMP_LIGHT },
                      ],
                },
              },
              label: {
                show: true,
                position: 'right',
                distance: 5,
                formatter: `${intFmt.format(Math.round(site.served_persons))}人 · ${Math.round(site.utilization * 100)}%`,
                color: isPerm ? VPERM_DEEP : VTEMP_DEEP,
                fontSize: 10.5,
                fontWeight: 700,
                fontFamily: NUM_FONT,
              },
            }
          }),
        },
      ],
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [topSitesKey, Boolean(onLocateSite)])

  const handleTopSiteClick = useCallback(
    (params: Record<string, unknown>) => {
      if (!onLocateSite) return
      const idx = typeof params.dataIndex === 'number' ? params.dataIndex : -1
      const site = topSitesRev[idx]
      if (site) onLocateSite(site)
    },
    [onLocateSite, topSitesRev],
  )

  const synthesisText = greenfield.total_new_sites === 0
    ? `在保留现状 ${intFmt.format(greenfield.existing_active_count)} 处场所基础上，当前覆盖水平已满足目标，无需新建避难所。`
    : greenfield.cost_saved_units > 0 && greenfield.cost_saved_ratio > 0
      ? `在保留现状 ${intFmt.format(greenfield.existing_active_count)} 处场所基础上，拟建 ${intFmt.format(greenfield.total_new_sites)} 处避难所（永久 ${intFmt.format(greenfield.permanent_count)} + 临时 ${intFmt.format(greenfield.temporary_count)}），新建设施平均负荷率 ${dec1Fmt.format(newUtilPct)}%，较全建永久方案节省建设成本 ${dec1Fmt.format(costSavedPct)}%。`
      : `在保留现状 ${intFmt.format(greenfield.existing_active_count)} 处场所基础上，拟建 ${intFmt.format(greenfield.total_new_sites)} 处避难所（永久 ${intFmt.format(greenfield.permanent_count)} + 临时 ${intFmt.format(greenfield.temporary_count)}），新建设施平均负荷率 ${dec1Fmt.format(newUtilPct)}%${walkMinStr ? `，规划加权步行 ${walkMinStr} 分钟` : ''}。`

  return (
    <div className="vz-gf" aria-label={`${region.town} 全域选址新建规划简报`}>
      {/* Top Hero Card */}
      <section className="rp-card vz-gf-hero">
        <div className="vz-hero-top">
          <div className="rp-hero-pills">
            <span className="rp-pill vz-pill-cyan">
              <Compass size={12} /> 全域选址新建规划
            </span>
            <span className={`rp-pill ${modeBadge.className}`}>{modeBadge.label}</span>
            <span className="rp-pill">{conditionsLabel}</span>
            {headerExtra}
          </div>

          <div className="vz-hero-actions">
            {onRollbackStage && (
              <button
                type="button"
                className="rp-rollback-btn"
                onClick={onRollbackStage}
                title="撤回选址新建阶段结果"
              >
                <Undo2 size={12.5} aria-hidden="true" /> 撤回本阶段
              </button>
            )}
            {onGoPlan && (
              <button type="button" className="rp-back-btn" onClick={onGoPlan}>
                <ArrowLeft size={13} /> 返回沙盘
              </button>
            )}
            <button
              type="button"
              className="vz-audit-chip"
              onClick={() => onOpenEvidence(turn.result_id ?? null)}
            >
              <ShieldCheck size={13} /> 校验明细
            </button>
          </div>
        </div>

        <div className="vz-hero-headline-row">
          <div className="vz-hero-titles">
            <div className="vz-gf-headline">
              <h1>
                全区覆盖率由 <span className="num">{dec1Fmt.format(baseCovPct)}%</span> 跃升至{' '}
                <span className="num vz-tone-cyan">{dec1Fmt.format(finalCovPct)}%</span>
              </h1>
              <span className="vz-gf-gain-pill num">+{intFmt.format(addedServed)} 人</span>
            </div>
            <p>{synthesisText}</p>
          </div>
        </div>

        <div className="vz-kpi-strip" aria-label="选址新建关键指标">
          <div className="vz-kpi-tile is-accent-cyan">
            <span className="vz-kpi-label">规划后服务规模</span>
            <strong className="vz-kpi-val num vz-tone-cyan">
              {intFmt.format(finalServed)}
              <em>人</em>
            </strong>
            <span className="vz-kpi-sub num">
              总需求 {intFmt.format(totalDemand)} 人 · 现状 {intFmt.format(baseServed)} 人
            </span>
          </div>

          <div className="vz-kpi-tile">
            <span className="vz-kpi-label">拟建规模结构</span>
            <strong className="vz-kpi-val num">
              {intFmt.format(greenfield.total_new_sites)}
              <em>处</em>
            </strong>
            <span className="vz-kpi-sub num">
              永久 {intFmt.format(greenfield.permanent_count)} · 临时 {intFmt.format(greenfield.temporary_count)}
            </span>
          </div>

          <div className="vz-kpi-tile is-accent-pine">
            <span className="vz-kpi-label">资源集约效率</span>
            <strong className="vz-kpi-val num vz-tone-pine">
              {dec1Fmt.format(newUtilPct)}
              <em>%</em>
            </strong>
            <span className="vz-kpi-sub num">
              {greenfield.cost_saved_units > 0
                ? `较纯永久省 ${formatCostUnits(greenfield.cost_saved_units)} 单位 / ${dec1Fmt.format(costSavedPct)}%`
                : `新增容量 ${intFmt.format(Math.round(greenfield.new_total_capacity))} 人`}
            </span>
          </div>

          <div className="vz-kpi-tile">
            <span className="vz-kpi-label">建设总成本</span>
            <strong className="vz-kpi-val num">
              {formatCostUnits(greenfield.total_cost_units)}
              <em>单位</em>
            </strong>
            <span className="vz-kpi-sub num">
              路网可达上限 {dec1Fmt.format(maxReachPct)}%{walkMinStr ? ` · 步行 ${walkMinStr} 分` : ''}
            </span>
          </div>
        </div>
      </section>

      {/* 3-Column Visual Bento */}
      <div className="vz-gf-grid">
        {/* Chart A: Coverage vs Cost Pareto Frontier */}
        <section className="rp-card vz-card vz-gf-chart" aria-label="覆盖率与建设成本帕累托曲线">
          <div className="vz-card-head">
            <div>
              <h3>覆盖率 vs 建设成本帕累托曲线</h3>
              <p>多目标档位边际成本曲线 · 兼顾高覆盖与省资源</p>
            </div>
            <span className="rp-pill vz-pill-cyan num">
              <TrendingUp size={11} /> 当前 {dec1Fmt.format(finalCovPct)}%
            </span>
          </div>

          <ResponsiveEChart option={paretoOption} height={206} />

          <div className="vz-insight-box is-cyan">
            <span className="vz-insight-badge">边际成本</span>
            <p>
              当前 <b className="num">{dec1Fmt.format(finalCovPct)}%</b> 成本{' '}
              <b className="num">{formatCostUnits(greenfield.total_cost_units)}</b> 单位
              {paretoData.nextHigher
                ? (
                    <>
                      {' '}· 再提至 <b className="num">{dec1Fmt.format(paretoData.nextHigher.covPct)}%</b> 需增{' '}
                      <b className="num">+{formatCostUnits(paretoData.nextHigher.cost - paretoData.current.cost)}</b> 单位
                    </>
                  )
                : greenfield.cost_saved_units > 0
                  ? (
                      <>
                        {' '}· 较全建永久省 <b className="num">{formatCostUnits(greenfield.cost_saved_units)}</b> 单位
                      </>
                    )
                  : ` · 横轴为建设成本（单位）`}
            </p>
          </div>
        </section>

        {/* Chart B: 3-Facility Capacity vs Actual Served */}
        <section className="rp-card vz-card vz-gf-chart" aria-label="三类设施容量与实际承接结构">
          <div className="vz-card-head">
            <div>
              <h3>三类设施容量与实际承接</h3>
              <p>对比有效容量与实际分配人数 · 验证资源无闲置</p>
            </div>
            <span className="rp-pill tone-pine num">新建负荷 {dec1Fmt.format(newUtilPct)}%</span>
          </div>

          <ResponsiveEChart option={mixOption} height={184} />

          <div className="vz-gf-mix-strip" aria-label="三类设施负荷摘要">
            {facilityMix.map((m) => (
              <div key={m.key} className="vz-gf-mix-cell">
                <div className="vz-gf-mix-head">
                  <span><i style={{ background: m.solid }} />{m.label}</span>
                  <b className="num" style={{ color: m.cap > 0 ? m.text : undefined }}>
                    {m.cap > 0 ? `${Math.round(m.utilPct)}%` : '—'}
                  </b>
                </div>
                <strong className="vz-gf-mix-val num">{formatWanPeople(m.served)}人</strong>
                <span className="vz-gf-mix-sub num">容量 {formatWanPeople(m.cap)}</span>
              </div>
            ))}
          </div>
        </section>

        {/* Chart C: Top-8 Proposed Virtual Shelters */}
        <section className="rp-card vz-card vz-gf-chart" aria-label="重点拟建虚拟避难所 Top-8">
          <div className="vz-card-head">
            <div>
              <h3>重点拟建虚拟避难所 Top-{Math.min(8, topSites.length || 8)}</h3>
              <p>按实际承接人数降序 · 点击定位 3D 虚拟柱体</p>
            </div>
            {onLocateSite && topSites.length > 0 && (
              <span className="rp-pill vz-pill-cyan">
                <MapPin size={11} /> 点击定位
              </span>
            )}
          </div>

          {topSites.length > 0 ? (
            <ResponsiveEChart
              option={topSitesOption}
              height={216}
              onClick={onLocateSite ? handleTopSiteClick : undefined}
            />
          ) : (
            <div className="vz-empty-chart-box">
              <p>当前方案未新增拟建虚拟避难所。</p>
            </div>
          )}

          <div className="vz-card-foot">
            <div className="vz-swatches">
              <span><i style={{ background: VPERM }} />永久 {intFmt.format(greenfield.permanent_unit_capacity)}人</span>
              <span><i style={{ background: VTEMP }} />临时 {intFmt.format(greenfield.temporary_unit_capacity)}人</span>
            </div>
            <span className="num">前 {topSites.length} 处占 {dec1Fmt.format(topSitesSharePct)}%</span>
          </div>
        </section>
      </div>
    </div>
  )
}
