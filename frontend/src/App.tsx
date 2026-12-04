import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Check, ChevronDown, LoaderCircle, MapPin, Play, Square } from 'lucide-react'
import { api, ApiError, C_FINAL_STATUSES } from './api/client'
import type { AssignmentRow, RegionMetadata, ShelterRecord, TurnEnvelope } from './api/types'
import { MapView } from './components/MapView'
import { PlanPanel } from './components/PlanPanel'
import { ResultsPage } from './components/ResultsPage'
import { EvidenceDrawer } from './components/EvidenceDrawer'
import { AgentDock } from './components/AgentDock'
import { useWorkspace, type WorkspaceMessage } from './state/workspace'
import {
  BUDGET_PRESETS, buildAssessPrompt, buildRecoveryPrompt, buildStressPrompt,
  intFmt, isAssessTurn, isRecoveryTurn, isStressTurn, latestTurn, num, pct,
  pickCandidates, pickMostLoadedShelter, stripOptionPrefix,
} from './utils/plan'

const BASE_LAYERS = ['boundary', 'population_heatmap', 'shelter_capacity']

type DemoBanner = {
  step: number
  total: number
  caption: string
  tone: 'blue' | 'vermilion' | 'pine'
}

function waitWithAbort(ms: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false)
  return new Promise((resolve) => {
    const timer = window.setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve(true)
    }, ms)
    const onAbort = () => {
      window.clearTimeout(timer)
      resolve(false)
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

function useAnimatedNumber(target: number | null, duration = 620): number | null {
  const [display, setDisplay] = useState<number | null>(target)
  const prevRef = useRef<number | null>(target)

  useEffect(() => {
    if (target === null) {
      prevRef.current = null
      setDisplay(null)
      return
    }
    if (typeof window === 'undefined' || !window.requestAnimationFrame) {
      prevRef.current = target
      setDisplay(target)
      return
    }
    const from = prevRef.current ?? 0
    if (Math.abs(target - from) < 1e-6) {
      setDisplay(target)
      return
    }
    let frame = 0
    const start = performance.now()
    const tick = (now: number) => {
      const t = Math.min(1, (now - start) / duration)
      const eased = 1 - Math.pow(1 - t, 3)
      const val = from + (target - from) * eased
      prevRef.current = val
      setDisplay(val)
      if (t < 1) frame = window.requestAnimationFrame(tick)
    }
    frame = window.requestAnimationFrame(tick)
    return () => window.cancelAnimationFrame(frame)
  }, [duration, target])

  return display
}

function useCurrentRegion() {
  const regionId = useWorkspace((s) => s.regionId)
  const localRegions = useQuery({ queryKey: ['local-regions'], queryFn: api.localRegions, staleTime: 5 * 60_000 })
  const cRegions = useQuery({ queryKey: ['c-regions'], queryFn: api.regions, refetchInterval: 30_000, retry: 1 })
  const localRegion = localRegions.data?.regions.find((item) => item.region_id === regionId)
    ?? localRegions.data?.regions[0]
  const serviceRegion = cRegions.data?.regions.find((item) => item.region_id === localRegion?.region_id)
  const region = localRegion ? {
    ...localRegion,
    enabled: serviceRegion?.enabled ?? true,
    exclusion_reason: serviceRegion?.exclusion_reason ?? null,
  } : undefined
  return { region, localRegions, cRegions }
}

function useShelters(regionId?: string) {
  const query = useQuery({
    queryKey: ['shelter-features', regionId],
    queryFn: () => api.geoJson(regionId!, 'shelter_capacity'),
    enabled: Boolean(regionId),
    staleTime: 30 * 60_000,
  })
  const shelters = useMemo<ShelterRecord[]>(() => {
    const features = query.data?.features ?? []
    return features
      .map((f) => {
        const p = (f.properties ?? {}) as Record<string, unknown>
        const coords = f.geometry && 'coordinates' in f.geometry ? (f.geometry.coordinates as number[]) : [0, 0]
        const id = String(p.shelter_id ?? '')
        if (!id) return null
        const name = String(p.shelter_name ?? p.shelter_name_demo ?? p.shelter_name_candidate ?? id)
        const address = String(p.address ?? p.address_demo ?? p.address_candidate ?? '')
        const community = String(p.community_name ?? p['所属社区（村）'] ?? '')
        const capRaw = Number(p.capacity_persons_effective ?? p.capacity_persons ?? 0)
        const areaRaw = p.area_sqm != null ? Number(p.area_sqm) : null
        return {
          shelter_id: id,
          name,
          address,
          community,
          capacity: Number.isFinite(capRaw) ? Math.round(capRaw) : 0,
          area_sqm: areaRaw != null && Number.isFinite(areaRaw) ? areaRaw : null,
          phone: p.phone ? String(p.phone) : null,
          capacity_level: String(p.capacity_level ?? 'medium'),
          lon: Number(coords[0] ?? 0),
          lat: Number(coords[1] ?? 0),
        }
      })
      .filter((s): s is ShelterRecord => s !== null)
  }, [query.data])
  return { shelters, isLoading: query.isLoading }
}

function useSession(region?: RegionMetadata) {
  const regionId = useWorkspace((s) => s.regionId)
  const sessionId = useWorkspace((s) => s.sessionId)
  const setSession = useWorkspace((s) => s.setSession)
  const setBusy = useWorkspace((s) => s.setSessionBusy)
  const setMessages = useWorkspace((s) => s.setMessages)
  const clearMessages = useWorkspace((s) => s.clearSessionMessages)
  const health = useQuery({ queryKey: ['c-health'], queryFn: api.health, refetchInterval: 15_000, retry: 1 })

  useEffect(() => {
    if (!region || !health.data || sessionId) return
    if (region.enabled === false) {
      setBusy(false, region.exclusion_reason
        ? `${region.town} 暂不支持规划：${region.exclusion_reason}`
        : `${region.town} 暂不支持规划，可切换到其他街道。`)
      return
    }
    let cancelled = false
    const restoreOrCreate = async () => {
      let failure: string | null = null
      setBusy(true)
      try {
        const key = `sp-session:${regionId}`
        const stored = sessionStorage.getItem(key)
        if (stored) {
          try {
            const existing = await api.getSession(stored)
            if (existing.region_id === regionId && existing.data_version === region.data_version) {
              if (!cancelled) {
                setSession(existing.session_id)
                if (existing.turns?.length) {
                  const fullTurns = await Promise.all(
                    existing.turns.map((t) => api.getTurn(t.turn_id).catch(() => null)),
                  )
                  const restored: WorkspaceMessage[] = []
                  for (const turn of fullTurns) {
                    if (!turn) continue
                    const ts = turn.created_at ?? new Date().toISOString()
                    if (turn.user_text) {
                      restored.push({ id: `${turn.turn_id}-user`, role: 'user', text: turn.user_text, createdAt: ts })
                    }
                    restored.push({ id: turn.turn_id, role: 'assistant', text: '', createdAt: ts, turn })
                  }
                  if (!cancelled && restored.length) setMessages(restored)
                }
              }
              return
            }
          } catch {
            sessionStorage.removeItem(key)
          }
        }
        const fresh = await api.createSession(regionId)
        if (!cancelled) {
          sessionStorage.setItem(key, fresh.session_id)
          setSession(fresh.session_id)
          clearMessages()
        }
      } catch (error) {
        failure = error instanceof Error ? error.message : '无法连接规划服务'
        if (!cancelled) setBusy(false, failure)
      } finally {
        if (!cancelled && !failure) setBusy(false)
      }
    }
    void restoreOrCreate()
    return () => { cancelled = true }
  }, [clearMessages, health.data, region, regionId, sessionId, setBusy, setMessages, setSession])

  return health
}

function useWorkflow() {
  const queryClient = useQueryClient()
  const sessionId = useWorkspace((s) => s.sessionId)
  const addMessage = useWorkspace((s) => s.addMessage)
  const updateTurn = useWorkspace((s) => s.updateTurn)
  const setActive = useWorkspace((s) => s.setActive)
  const [submitting, setSubmitting] = useState(false)
  const submittingRef = useRef(false)
  const activeTurnIdRef = useRef<string | null>(null)
  const [localError, setLocalError] = useState<string | null>(null)

  const cancel = useCallback(() => {
    const tid = activeTurnIdRef.current ?? useWorkspace.getState().activeTurnId
    if (tid) void api.cancelTurn(tid).catch(() => {})
  }, [])

  const run = useCallback(async (
    prompt: string,
    options?: { fresh?: boolean; signal?: AbortSignal },
  ): Promise<TurnEnvelope | null> => {
    const text = prompt.trim()
    const sid = useWorkspace.getState().sessionId ?? sessionId
    if (!text || !sid || submittingRef.current) return null
    if (options?.signal?.aborted) return null
    submittingRef.current = true
    setSubmitting(true)
    setLocalError(null)
    try {
      if (options?.fresh) await api.resetSession(sid)
      if (options?.signal?.aborted) return null
      const ack = await api.submitTurn(sid, text, crypto.randomUUID())
      activeTurnIdRef.current = ack.turn_id
      const now = new Date().toISOString()
      addMessage({ id: `${ack.turn_id}-user`, role: 'user', text, createdAt: now })
      addMessage({ id: ack.turn_id, role: 'assistant', text: '', createdAt: now, turn: ack })
      updateTurn(ack)
      setActive(ack.turn_id, ack.status)
      let current = ack
      const start = Date.now()
      while (!C_FINAL_STATUSES.has(current.status) && Date.now() - start < 190_000) {
        if (options?.signal?.aborted) {
          void api.cancelTurn(ack.turn_id).catch(() => {})
          return null
        }
        const ok = await waitWithAbort(500, options?.signal ?? new AbortController().signal)
        if (!ok || options?.signal?.aborted) {
          void api.cancelTurn(ack.turn_id).catch(() => {})
          return null
        }
        current = await api.getTurn(ack.turn_id)
        const isExplain = current.task_type === 'explain_result' || current.intent === 'explain_result'
        if (current.status === 'SUCCEEDED' && current.result_id && !isExplain) {
          const rid = current.result_id
          await queryClient.fetchQuery({
            queryKey: ['result-layers', sid, rid],
            queryFn: () => api.resultLayers(sid, rid),
          }).catch(() => {})
        }
        updateTurn(current)
      }
      if (!C_FINAL_STATUSES.has(current.status)) {
        setLocalError('计算超时，请稍后重试。')
        return current
      }
      const isExplain = current.task_type === 'explain_result' || current.intent === 'explain_result'
      if (current.status === 'SUCCEEDED' && current.result_id && !isExplain) {
        const rid = current.result_id
        await queryClient.fetchQuery({
          queryKey: ['result-layers', sid, rid],
          queryFn: () => api.resultLayers(sid, rid),
        }).catch(() => {})
      }
      return current
    } catch (error) {
      if (options?.signal?.aborted) return null
      const msg = error instanceof ApiError ? `${error.message}（HTTP ${error.status}）` : error instanceof Error ? error.message : '请求失败'
      setLocalError(msg)
      return null
    } finally {
      activeTurnIdRef.current = null
      submittingRef.current = false
      setSubmitting(false)
    }
  }, [addMessage, queryClient, sessionId, setActive, updateTurn])

  return { run, cancel, submitting, localError }
}

type FloatingKpisProps = {
  coverage: number | null
  served: number | null
  total: number | null
  delta: number | null
  deltaTone: 'neutral' | 'damage' | 'recovery'
  deltaLabel: string
  deltaSub: string
  stageLabel: string
  walkMin: number
}

function FloatingKpiCards({
  coverage, served, total, delta, deltaTone, deltaLabel, deltaSub, stageLabel, walkMin,
}: FloatingKpisProps) {
  const animCov = useAnimatedNumber(coverage !== null ? (coverage <= 1 ? coverage * 100 : coverage) : null)
  const animServed = useAnimatedNumber(served)
  const animDelta = useAnimatedNumber(delta)

  return (
    <section className="dx-kpi-strip" aria-label="关键规划指标">
      <div className="dx-kpi-card">
        <span className="dx-kpi-label">
          <i className={`dx-kpi-dot ${coverage !== null ? 'tone-blue' : 'tone-muted'}`} aria-hidden="true" />
          覆盖率
        </span>
        <strong className={`num ${animCov === null ? 'is-empty' : ''}`}>
          {animCov !== null ? <>{animCov.toFixed(1)}<em className="is-pct">%</em></> : '—'}
        </strong>
        <small>{coverage !== null ? `${stageLabel} · ${walkMin}分钟` : `${walkMin} 分钟步行`}</small>
      </div>

      <div className="dx-kpi-card">
        <span className="dx-kpi-label">
          <i className={`dx-kpi-dot ${served !== null ? 'tone-ink' : 'tone-muted'}`} aria-hidden="true" />
          已服务人数
        </span>
        <strong className={`num ${animServed === null ? 'is-empty' : ''}`}>
          {animServed !== null ? intFmt.format(Math.round(animServed)) : '—'}
          {animServed !== null && <em>人</em>}
        </strong>
        <small className="num">{total !== null ? `总需求 ${intFmt.format(total)}` : '等待评估'}</small>
      </div>

      <div className={`dx-kpi-card tone-${deltaTone}`}>
        <span className="dx-kpi-label">
          <i className={`dx-kpi-dot tone-${deltaTone === 'neutral' ? 'muted' : deltaTone}`} aria-hidden="true" />
          {deltaLabel}
        </span>
        <strong className={`num ${animDelta === null ? 'is-empty' : ''}`}>
          {animDelta !== null
            ? `${animDelta > 0 ? '+' : animDelta < 0 ? '−' : ''}${intFmt.format(Math.round(Math.abs(animDelta)))}`
            : '—'}
          {animDelta !== null && <em>人</em>}
        </strong>
        <small>{deltaSub}</small>
      </div>
    </section>
  )
}

export default function App() {
  const queryClient = useQueryClient()
  const { region, localRegions, cRegions } = useCurrentRegion()
  const health = useSession(region)
  const { shelters } = useShelters(region?.region_id)
  const flow = useWorkflow()

  const regionId = useWorkspace((s) => s.regionId)
  const setRegion = useWorkspace((s) => s.setRegion)
  const sessionId = useWorkspace((s) => s.sessionId)
  const sessionError = useWorkspace((s) => s.sessionError)
  const activeResultId = useWorkspace((s) => s.activeResultId)
  const messages = useWorkspace((s) => s.messages)
  const page = useWorkspace((s) => s.page)
  const setPage = useWorkspace((s) => s.setPage)
  const setPlanTab = useWorkspace((s) => s.setPlanTab)
  const walkMin = useWorkspace((s) => s.walkMin)
  const setIs3D = useWorkspace((s) => s.setIs3D)
  const evidenceOpen = useWorkspace((s) => s.evidenceOpen)
  const setEvidenceOpen = useWorkspace((s) => s.setEvidenceOpen)
  const clearSessionMessages = useWorkspace((s) => s.clearSessionMessages)
  const setStressedShelterIds = useWorkspace((s) => s.setStressedShelterIds)
  const setSelectedShelterId = useWorkspace((s) => s.setSelectedShelterId)
  const setBudgetId = useWorkspace((s) => s.setBudgetId)
  const setRecoveryPlan = useWorkspace((s) => s.setRecoveryPlan)
  const flyTo = useWorkspace((s) => s.flyTo)
  const flyToOverview = useWorkspace((s) => s.flyToOverview)

  const [activeLayers, setActiveLayers] = useState<string[]>(BASE_LAYERS)
  const [regionMenuOpen, setRegionMenuOpen] = useState(false)
  const [evidenceResultId, setEvidenceResultId] = useState<string | null>(null)
  const [snapshotView, setSnapshotView] = useState<'baseline' | 'damaged' | 'recovered'>('recovered')
  const [demoBanner, setDemoBanner] = useState<DemoBanner | null>(null)

  const demoAbortRef = useRef<AbortController | null>(null)
  const regionMenuRef = useRef<HTMLDivElement>(null)

  const stopDemo = useCallback(() => {
    if (demoAbortRef.current) {
      demoAbortRef.current.abort()
      demoAbortRef.current = null
    }
    setDemoBanner(null)
  }, [])

  useEffect(() => {
    setActiveLayers(BASE_LAYERS)
    stopDemo()
  }, [regionId, stopDemo])

  useEffect(() => () => { stopDemo() }, [stopDemo])

  useEffect(() => {
    if (!demoBanner) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') stopDemo()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [demoBanner, stopDemo])

  useEffect(() => {
    if (!regionMenuOpen) return
    const onPointerDown = (event: MouseEvent) => {
      if (regionMenuRef.current && !regionMenuRef.current.contains(event.target as Node)) {
        setRegionMenuOpen(false)
      }
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setRegionMenuOpen(false)
    }
    window.addEventListener('mousedown', onPointerDown)
    window.addEventListener('keydown', onKeyDown)
    return () => {
      window.removeEventListener('mousedown', onPointerDown)
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [regionMenuOpen])

  const fetchResultRows = useCallback(async (resultId: string): Promise<AssignmentRow[]> => {
    const sid = useWorkspace.getState().sessionId ?? sessionId
    if (!sid || !resultId) return []
    const resp = await queryClient.fetchQuery({
      queryKey: ['result-layers', sid, resultId],
      queryFn: () => api.resultLayers(sid, resultId),
    }).catch(() => null)
    return resp?.layers.find((l) => l.layer_id === 'shelter_utilization')?.rows
      ?? resp?.layers.find((l) => l.layer_id === 'shelter_utilization_baseline')?.rows
      ?? resp?.layers[0]?.rows
      ?? []
  }, [queryClient, sessionId])

  const resultLayersQuery = useQuery({
    queryKey: ['result-layers', sessionId, activeResultId],
    queryFn: () => api.resultLayers(sessionId!, activeResultId!),
    enabled: Boolean(sessionId && activeResultId),
    retry: false,
  })
  const layerMap = useMemo(() => {
    const m: Record<string, NonNullable<typeof resultLayersQuery.data>['layers'][number]> = {}
    for (const l of resultLayersQuery.data?.layers ?? []) m[l.layer_id] = l
    return m
  }, [resultLayersQuery.data])

  const hasThreeState = Boolean(
    layerMap.shelter_utilization_baseline?.rows?.length
    && layerMap.shelter_utilization_damaged?.rows?.length
    && layerMap.shelter_utilization_recovered?.rows?.length,
  )

  useEffect(() => {
    if (hasThreeState) setSnapshotView('recovered')
  }, [activeResultId, hasThreeState])

  const resultRows = useMemo(() => {
    if (hasThreeState) {
      if (snapshotView === 'baseline') return layerMap.shelter_utilization_baseline?.rows ?? []
      if (snapshotView === 'damaged') return layerMap.shelter_utilization_damaged?.rows ?? []
      return layerMap.shelter_utilization_recovered?.rows ?? []
    }
    return layerMap.shelter_utilization?.rows ?? []
  }, [hasThreeState, layerMap, snapshotView])

  const assessTurn = latestTurn(messages, isAssessTurn)
  const stressTurn = latestTurn(messages, isStressTurn)
  const recoveryTurn = latestTurn(messages, isRecoveryTurn)

  const expandedShelterIds = useMemo(() => {
    if (!recoveryTurn || snapshotView !== 'recovered') return []
    const comp = recoveryTurn.composite?.comparison
    return (comp?.selected_option_ids ?? comp?.recovered?.selected_option_ids ?? []).map(stripOptionPrefix)
  }, [recoveryTurn, snapshotView])

  // Real-data top-right KPI cards synchronized with active scenario / 3-state view
  const kpi = useMemo<FloatingKpisProps>(() => {
    const comp = recoveryTurn?.composite?.comparison
    const recBase = num(comp?.baseline?.served_demand)
    const recDmg = num(comp?.damaged?.served_demand)
    const recOpt = num(comp?.recovered?.optimized_served_demand)
    const recTotal = num(comp?.recovered?.total_demand) ?? num(comp?.baseline?.total_demand)

    if (recoveryTurn && recOpt !== null && recDmg !== null) {
      if (hasThreeState && snapshotView === 'baseline' && recBase !== null) {
        return {
          coverage: recTotal ? recBase / recTotal : null,
          served: recBase,
          total: recTotal,
          delta: 0,
          deltaTone: 'neutral',
          deltaLabel: '受灾 / 恢复变化',
          deltaSub: '灾前基准状态',
          stageLabel: '灾前',
          walkMin,
        }
      }
      if (hasThreeState && snapshotView === 'damaged') {
        const loss = recBase !== null ? -(recBase - recDmg) : null
        return {
          coverage: recTotal ? recDmg / recTotal : null,
          served: recDmg,
          total: recTotal,
          delta: loss,
          deltaTone: 'damage',
          deltaLabel: '受灾损失',
          deltaSub: '相对灾前基准',
          stageLabel: '受灾后',
          walkMin,
        }
      }
      return {
        coverage: recTotal ? recOpt / recTotal : null,
        served: recOpt,
        total: recTotal,
        delta: recOpt - recDmg,
        deltaTone: 'recovery',
        deltaLabel: '恢复新增',
        deltaSub: '全局优化净增',
        stageLabel: '恢复后',
        walkMin,
      }
    }

    const lastSpatial = latestTurn(messages, (t) => isAssessTurn(t) || isStressTurn(t))
    if (lastSpatial && isStressTurn(lastSpatial)) {
      const dmgServed = num(lastSpatial.metrics?.served_demand)
      const dmgTotal = num(lastSpatial.metrics?.total_demand)
      const dmgCov = num(lastSpatial.metrics?.coverage_ratio)
      const baseServed = num(assessTurn?.metrics?.served_demand)
      const loss = baseServed !== null && dmgServed !== null ? -(baseServed - dmgServed) : null
      return {
        coverage: dmgCov,
        served: dmgServed,
        total: dmgTotal,
        delta: loss,
        deltaTone: loss !== null ? 'damage' : 'neutral',
        deltaLabel: '受灾变化',
        deltaSub: loss !== null ? '停用减少服务' : '受灾推演结果',
        stageLabel: '受灾后',
        walkMin,
      }
    }

    if (assessTurn) {
      return {
        coverage: num(assessTurn.metrics?.coverage_ratio),
        served: num(assessTurn.metrics?.served_demand),
        total: num(assessTurn.metrics?.total_demand),
        delta: null,
        deltaTone: 'neutral',
        deltaLabel: '受灾 / 恢复变化',
        deltaSub: '待受灾推演',
        stageLabel: '现状',
        walkMin,
      }
    }

    return {
      coverage: null,
      served: null,
      total: null,
      delta: null,
      deltaTone: 'neutral',
      deltaLabel: '受灾 / 恢复变化',
      deltaSub: '待运行推演',
      stageLabel: '现状',
      walkMin,
    }
  }, [assessTurn, hasThreeState, messages, recoveryTurn, snapshotView, stressTurn, walkMin])

  const regionOptions = useMemo(() => {
    const all = localRegions.data?.regions ?? []
    return all.map((item) => {
      const serviceRegion = cRegions.data?.regions.find((row) => row.region_id === item.region_id)
      return { ...item, enabled: serviceRegion?.enabled ?? true }
    })
  }, [cRegions.data?.regions, localRegions.data?.regions])

  const online = health.data?.status === 'ok'
  const ready = Boolean(online && sessionId && region?.enabled !== false)
  const hasResults = Boolean(recoveryTurn)
  const demoRunning = Boolean(demoBanner)

  const toggleDemo = useCallback(async () => {
    if (demoAbortRef.current) {
      stopDemo()
      return
    }
    if (!region || !sessionId || !ready || !shelters.length || flow.submitting) return
    const controller = new AbortController()
    demoAbortRef.current = controller
    const { signal } = controller

    try {
      const { walkMin: wm, demandRatio: dr } = useWorkspace.getState()
      setPage('plan')
      setPlanTab('assess')
      setIs3D(true)
      setSelectedShelterId(null)
      setStressedShelterIds([])
      clearSessionMessages()
      flyToOverview({ pitch: 50, bearing: -18, duration: 950 })
      setDemoBanner({
        step: 1,
        total: 4,
        caption: `现状评估：3D 全景计算 ${wm} 分钟步行可达（${Math.round(dr * 100)}% 需求）…`,
        tone: 'blue',
      })
      if (!await waitWithAbort(500, signal)) return

      const aTurn = await flow.run(buildAssessPrompt(region.town, wm, dr), { fresh: true, signal })
      if (signal.aborted || !aTurn || aTurn.status !== 'SUCCEEDED') return

      const assessRows = aTurn.result_id ? await fetchResultRows(aTurn.result_id) : []
      if (signal.aborted) return

      const cov = num(aTurn.metrics?.coverage_ratio)
      const srv = num(aTurn.metrics?.served_demand)
      setDemoBanner({
        step: 1,
        total: 4,
        caption: cov !== null && srv !== null
          ? `现状评估完成：覆盖率 ${pct(cov)}，已服务 ${intFmt.format(srv)} 人`
          : '现状评估完成：已标注全区避难场所负载',
        tone: 'blue',
      })
      if (!await waitWithAbort(1400, signal)) return

      // Step 2: 受灾模拟 — smooth 3D angled glide to highest-load shelter
      setPlanTab('damage')
      const target = pickMostLoadedShelter(shelters, assessRows)
      if (!target) return
      setStressedShelterIds([target.shelter_id])
      flyTo(target.lon, target.lat, target.shelter_id, 14.6, { pitch: 54, bearing: -28, duration: 1100 })
      setDemoBanner({
        step: 2,
        total: 4,
        caption: `受灾模拟：停用负载最高的「${target.name}」…`,
        tone: 'vermilion',
      })
      if (!await waitWithAbort(1000, signal)) return

      const sTurn = await flow.run(buildStressPrompt(region.town, [target.shelter_id], wm, dr), { fresh: true, signal })
      if (signal.aborted || !sTurn || sTurn.status !== 'SUCCEEDED') return

      if (sTurn.result_id) await fetchResultRows(sTurn.result_id)
      if (signal.aborted) return

      const stressSrv = num(sTurn.metrics?.served_demand)
      const loss = srv !== null && stressSrv !== null ? Math.max(0, srv - stressSrv) : null
      setDemoBanner({
        step: 2,
        total: 4,
        caption: loss !== null
          ? `受灾模拟完成：停用后减少服务 ${intFmt.format(loss)} 人`
          : `受灾模拟完成：已模拟「${target.name}」停用影响`,
        tone: 'vermilion',
      })
      if (!await waitWithAbort(1600, signal)) return

      // Step 3: 恢复规划 — frame damaged + expanded shelters in 3D
      setPlanTab('recover')
      const midPreset = BUDGET_PRESETS.find((b) => b.id === 'mid') ?? BUDGET_PRESETS[1]
      const candidates = pickCandidates(shelters, [target.shelter_id])
      if (!candidates.length) return
      setBudgetId('mid')
      setRecoveryPlan({
        budget: midPreset.value,
        damagedIds: [target.shelter_id],
        candidates,
        walkMin: wm,
        demandRatio: dr,
      })
      setDemoBanner({
        step: 3,
        total: 4,
        caption: `恢复规划：适中预算（${midPreset.value} 单位）求解全局最优扩容…`,
        tone: 'pine',
      })
      const rTurn = await flow.run(
        buildRecoveryPrompt(region.town, [target.shelter_id], midPreset.value, candidates, wm, dr),
        { fresh: true, signal },
      )
      if (signal.aborted || !rTurn || rTurn.status !== 'SUCCEEDED') return

      if (rTurn.result_id) await fetchResultRows(rTurn.result_id)
      if (signal.aborted) return

      setSelectedShelterId(null)
      const comp = rTurn.composite?.comparison
      const expIds = (comp?.selected_option_ids ?? comp?.recovered?.selected_option_ids ?? []).map(stripOptionPrefix)
      const focusPts = shelters.filter((s) => s.shelter_id === target.shelter_id || expIds.includes(s.shelter_id))
      if (focusPts.length) {
        const avgLon = focusPts.reduce((sum, s) => sum + s.lon, 0) / focusPts.length
        const avgLat = focusPts.reduce((sum, s) => sum + s.lat, 0) / focusPts.length
        flyTo(avgLon, avgLat, undefined, 13.9, { pitch: 50, bearing: 14, duration: 1100 })
      }

      const recGain = comp
        ? (num(comp.recovered?.optimized_served_demand) ?? 0) - (num(comp.damaged?.served_demand) ?? 0)
        : null
      setDemoBanner({
        step: 3,
        total: 4,
        caption: recGain !== null
          ? `恢复规划完成：恢复后多安置 +${intFmt.format(recGain)} 人`
          : '恢复规划完成：地图已高亮扩容场所',
        tone: 'pine',
      })
      if (!await waitWithAbort(2200, signal)) return

      // Step 4: 效果页
      setPage('results')
      setDemoBanner({
        step: 4,
        total: 4,
        caption: '效果简报：查看灾前 / 受灾后 / 恢复后对比与扩容方案',
        tone: 'pine',
      })
      await waitWithAbort(2200, signal)
    } finally {
      if (demoAbortRef.current === controller) {
        demoAbortRef.current = null
        setDemoBanner(null)
      }
    }
  }, [
    clearSessionMessages, fetchResultRows, flow, flyTo, flyToOverview, ready, region,
    sessionId, setBudgetId, setIs3D, setPage, setPlanTab, setRecoveryPlan,
    setSelectedShelterId, setStressedShelterIds, shelters, stopDemo,
  ])

  const resetSession = useCallback(() => {
    const sid = useWorkspace.getState().sessionId ?? sessionId
    if (sid) void api.resetSession(sid).catch(() => {})
    clearSessionMessages()
    setStressedShelterIds([])
    setSelectedShelterId(null)
  }, [clearSessionMessages, sessionId, setSelectedShelterId, setStressedShelterIds])

  if (localRegions.isLoading || !region) {
    return (
      <div className="boot-screen">
        <LoaderCircle size={22} className="spin" />
        <span>正在加载…</span>
      </div>
    )
  }

  return (
    <div className="dx-root">
      <header className="dx-topbar">
        <div className="dx-brand">
          <span className="dx-brand-mark" aria-hidden="true">
            <svg width="26" height="26" viewBox="0 0 26 26" fill="none">
              <rect width="26" height="26" rx="7" fill="#111827" />
              <path d="M13 6V20M6 13H20" stroke="#FFFFFF" strokeWidth="1.4" strokeOpacity="0.42" strokeLinecap="round" />
              <circle cx="13" cy="13" r="3.2" fill="#FFFFFF" />
              <circle cx="18.5" cy="7.5" r="2.2" fill="#2F6BFF" />
            </svg>
          </span>
          <strong>ShelterPlan</strong>
        </div>

        <span className="dx-top-sep" aria-hidden="true" />

        <div className="dx-region" ref={regionMenuRef}>
          <button
            type="button"
            className="dx-region-btn"
            onClick={() => setRegionMenuOpen((v) => !v)}
            aria-expanded={regionMenuOpen}
          >
            <MapPin size={13} />
            <span>中山 · {region.town}</span>
            <ChevronDown size={13} />
          </button>
          {region.enabled === false && <span className="dx-region-badge">暂不支持规划</span>}
          {regionMenuOpen && (
            <div className="dx-popover">
              {regionOptions.map((opt) => (
                <button
                  key={opt.region_id}
                  type="button"
                  className={`dx-region-opt ${opt.region_id === region.region_id ? 'selected' : ''}`}
                  onClick={() => { setRegion(opt.region_id); setRegionMenuOpen(false) }}
                >
                  <div>
                    <strong>{opt.town}</strong>
                    <small>{opt.enabled === false ? '数据核验中，暂不支持规划' : `${opt.shelters} 处避难场所`}</small>
                  </div>
                  {opt.region_id === region.region_id && <Check size={14} />}
                </button>
              ))}
            </div>
          )}
        </div>

        <span className="dx-top-sep" aria-hidden="true" />

        <nav className="dx-tabs" role="tablist" aria-label="页面">
          <button
            type="button"
            role="tab"
            aria-selected={page === 'plan'}
            className={page === 'plan' ? 'active' : ''}
            onClick={() => setPage('plan')}
          >
            <span className="dx-tab-num">①</span> 规划
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={page === 'results'}
            className={page === 'results' ? 'active' : ''}
            onClick={() => setPage('results')}
          >
            <span className="dx-tab-num">②</span> 效果{hasResults && <i className="dx-tab-dot" aria-hidden="true" />}
          </button>
        </nav>

        <span className="dx-top-sep" aria-hidden="true" />

        <button
          type="button"
          className={`dx-demo-btn ${demoRunning ? 'is-active' : ''}`}
          disabled={!demoRunning && (!ready || !shelters.length || flow.submitting)}
          onClick={() => void toggleDemo()}
          aria-pressed={demoRunning}
        >
          {demoRunning ? <><Square size={10} fill="currentColor" /> 停止演示</> : <><Play size={10} fill="currentColor" /> 演示模式</>}
        </button>

        <div className={`dx-status ${online ? 'ok' : 'off'}`} title={online ? '规划服务在线' : '规划服务未连接'}>
          <i /><span>{online ? '服务在线' : '服务未连接'}</span>
        </div>
      </header>

      <div className="dx-body">
        <div className="dx-map">
          <MapView
            region={region}
            shelters={shelters}
            activeLayers={activeLayers}
            onActiveLayersChange={setActiveLayers}
            resultRows={resultRows}
            expandedShelterIds={expandedShelterIds}
          />
        </div>

        {page === 'plan' && (
          <>
            <PlanPanel
              region={region}
              shelters={shelters}
              ready={ready}
              sessionError={sessionError}
              submitting={flow.submitting}
              demoRunning={demoRunning}
              localError={flow.localError}
              resultRows={resultRows}
              onRun={(prompt, options) => flow.run(prompt, options)}
              onFetchResultRows={fetchResultRows}
            />

            <FloatingKpiCards {...kpi} />

            {hasThreeState && (
              <div className="tri-state-switcher dx-snapshot" role="group" aria-label="地图状态切换">
                {([
                  { id: 'baseline', label: '灾前' },
                  { id: 'damaged', label: '受灾后' },
                  { id: 'recovered', label: '恢复后' },
                ] as const).map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    className={`tss-btn ${snapshotView === item.id ? `active tone-${item.id}` : ''}`}
                    onClick={() => setSnapshotView(item.id)}
                  >
                    {item.label}
                  </button>
                ))}
              </div>
            )}
          </>
        )}

        {page === 'results' && (
          <ResultsPage
            shelters={shelters}
            layers={resultLayersQuery.data?.layers}
            onOpenEvidence={(rid) => {
              setEvidenceResultId(rid)
              setEvidenceOpen(true)
            }}
          />
        )}

        {demoBanner && (
          <div className={`dx-demo-chyron ${page === 'results' ? 'on-results' : ''} tone-${demoBanner.tone}`} role="status" aria-live="polite">
            <div className="dx-demo-row">
              <span className="dx-demo-step num">
                <i className="dx-demo-pulse" aria-hidden="true" />
                0{demoBanner.step} / 0{demoBanner.total}
              </span>
              <p className="dx-demo-text">{demoBanner.caption}</p>
              <button type="button" className="dx-demo-stop" onClick={stopDemo}>ESC 停止</button>
            </div>
            <div className="dx-demo-progress">
              <i style={{ width: `${(demoBanner.step / demoBanner.total) * 100}%` }} />
            </div>
          </div>
        )}

        <AgentDock
          region={region}
          shelters={shelters}
          ready={ready}
          submitting={flow.submitting}
          demoRunning={demoRunning}
          localError={flow.localError}
          onRun={(prompt, options) => flow.run(prompt, options)}
          onCancel={flow.cancel}
          onResetSession={resetSession}
          onOpenEvidence={(rid) => {
            setEvidenceResultId(rid ?? null)
            setEvidenceOpen(true)
          }}
        />
      </div>

      {evidenceOpen && (
        <EvidenceDrawer
          region={region}
          shelters={shelters}
          sessionId={sessionId}
          resultId={evidenceResultId ?? activeResultId}
          resultRows={resultRows}
          onClose={() => setEvidenceOpen(false)}
        />
      )}
    </div>
  )
}
