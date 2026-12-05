import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Check, ChevronDown, LoaderCircle, MapPin, Play, Square } from 'lucide-react'
import { api, ApiError, C_FINAL_STATUSES } from './api/client'
import type { AssignmentRow, ProposedShelterSite, RegionMetadata, ShelterRecord, TurnEnvelope } from './api/types'
import { MapView } from './components/MapView'
import { PlanPanel } from './components/PlanPanel'
import { ResultsPage } from './components/ResultsPage'
import { EvidenceDrawer } from './components/EvidenceDrawer'
import { AgentDock } from './components/AgentDock'
import { DemoDirectorBar, useDemoDirector } from './components/DemoDirector'
import { isDisasterCoveredByGreenfield, turnStage, useWorkspace, type PlanningStage, type WorkspaceMessage } from './state/workspace'
import {
  BUDGET_PRESETS, buildAssessPrompt, buildRecoveryPrompt,
  intFmt, isAssessTurn, isGreenfieldTurn, isOptimizeOrInterveneTurn, isRecoveryTurn, isStressTurn,
  latestTurn, num, pickCandidates, pickMostLoadedShelter, stripOptionPrefix,
} from './utils/plan'

const OPTION_ID_RE = /(?:RECOVERY|OPT|CAP)_[a-zA-Z0-9_-]+/gi

function extractSelectedOptionIds(turn: TurnEnvelope): string[] {
  const comp = turn.composite?.comparison
  const direct = comp?.selected_option_ids
    ?? comp?.recovered?.selected_option_ids
    ?? turn.greedy_comparison?.mip_selected_option_ids
  let raw: string[] = Array.isArray(direct) && direct.length ? direct : []
  if (!raw.length && turn.message) {
    const targeted = turn.message.match(/【(?:干预优化|优化结果)】选中措施：([^\n。]+)/)
      ?? turn.message.match(/【干预建议】([^\n。]+)/)
    if (targeted?.[1]) {
      raw = targeted[1].match(OPTION_ID_RE) ?? []
    } else {
      const nonGreedy = turn.message
        .split(/\r?\n/)
        .filter((line) => !/Greedy|贪心/i.test(line))
        .join('\n')
      raw = nonGreedy.match(OPTION_ID_RE) ?? []
    }
  }
  const byShelter = new Map<string, string>()
  for (const optId of raw) {
    const sid = stripOptionPrefix(optId)
    if (sid && !byShelter.has(sid)) byShelter.set(sid, optId)
  }
  return Array.from(byShelter.values())
}

const BASE_LAYERS = ['boundary', 'population_heatmap', 'shelter_capacity']

const STAGE_LABELS: Record<PlanningStage, string> = {
  assess: '现状评估',
  damage: '受灾模拟',
  recover: '恢复规划',
  greenfield: '选址新建',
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
    const tick = () => {
      const t = Math.max(0, Math.min(1, (performance.now() - start) / duration))
      const eased = 1 - Math.pow(1 - t, 3)
      const val = t >= 1 ? target : from + (target - from) * eased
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

function formatExclusionReason(town: string, reason?: string | null): string {
  const raw = (reason ?? '').trim()
  if (!raw) return `${town}数据正在核验中，暂不支持在线规划，可切换至石岐街道或东区街道。`
  if (/EXCLUDED_GEO_DRIFT/i.test(raw) || /snap/i.test(raw)) {
    const thresholdMatch = raw.match(/(\d+(?:\.\d+)?)\s*m\s+shelter\s+snap/i)
    const threshold = thresholdMatch ? `${thresholdMatch[1]} 米` : '200 米'
    return `${town}数据正在核验（部分避难场所与步行路网偏差超 ${threshold}），暂不支持在线规划，可切换至石岐街道或东区街道。`
  }
  const clean = raw.replace(/^[A-Z0-9_]+:\s*/, '').trim()
  if (/[\u4e00-\u9fff]/.test(clean) && clean) return `${town}暂不支持在线规划：${clean}`
  return `${town}数据尚未通过空间准入核验，暂不支持在线规划，可切换至石岐街道或东区街道。`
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
      setBusy(false, formatExclusionReason(region.town, region.exclusion_reason))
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
    options?: { fresh?: boolean; signal?: AbortSignal; displayText?: string; snapshotId?: string },
  ): Promise<TurnEnvelope | null> => {
    const text = prompt.trim()
    const sid = useWorkspace.getState().sessionId ?? sessionId
    if (!text || !sid || submittingRef.current) return null
    if (options?.signal?.aborted) return null
    submittingRef.current = true
    setSubmitting(true)
    setLocalError(null)
    let snapId = options?.snapshotId ?? null
    if (!snapId) {
      const ws = useWorkspace.getState()
      const prevSpatial = latestTurn(ws.messages, (t) => turnStage(t) !== null)
      const prevStage = turnStage(prevSpatial)
      const prevLabel = prevStage ? STAGE_LABELS[prevStage] : '初始沙盘'
      snapId = ws.pushStageSnapshot(prevLabel, prevStage)
    }
    let keepSnapshot = false
    try {
      if (options?.fresh) await api.resetSession(sid)
      if (options?.signal?.aborted) return null
      const ack = await api.submitTurn(sid, text, crypto.randomUUID())
      activeTurnIdRef.current = ack.turn_id
      const now = new Date().toISOString()
      addMessage({ id: `${ack.turn_id}-user`, role: 'user', text: options?.displayText?.trim() || text, createdAt: now })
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
      if (!isExplain && turnStage(current) !== null) {
        keepSnapshot = true
      }
      return current
    } catch (error) {
      if (options?.signal?.aborted) return null
      const msg = error instanceof ApiError ? `${error.message}（HTTP ${error.status}）` : error instanceof Error ? error.message : '请求失败'
      setLocalError(msg)
      return null
    } finally {
      if (!keepSnapshot && snapId) {
        useWorkspace.getState().discardStageSnapshot(snapId)
      }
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
  greenfieldMix?: { permanent: number; temporary: number } | null
  stageLabel: string
  walkMin: number
}

function FloatingKpiCards({
  coverage, served, total, delta, deltaTone, deltaLabel, deltaSub, greenfieldMix, stageLabel, walkMin,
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
        {greenfieldMix ? (
          <small className="dx-kpi-mix num">
            <span className="dx-mix-item is-vperm">
              <i className="dx-mix-dot is-vperm" aria-hidden="true" />
              永久 {greenfieldMix.permanent}
            </span>
            <span className="dx-mix-sep" aria-hidden="true"> · </span>
            <span className="dx-mix-item is-vtemp">
              <i className="dx-mix-dot is-vtemp" aria-hidden="true" />
              临时 {greenfieldMix.temporary}
            </span>
          </small>
        ) : (
          <small>{deltaSub}</small>
        )}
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
  const walkMin = useWorkspace((s) => s.walkMin)
  const evidenceOpen = useWorkspace((s) => s.evidenceOpen)
  const setEvidenceOpen = useWorkspace((s) => s.setEvidenceOpen)
  const clearSessionMessages = useWorkspace((s) => s.clearSessionMessages)
  const stressedShelterIds = useWorkspace((s) => s.stressedShelterIds)
  const setStressedShelterIds = useWorkspace((s) => s.setStressedShelterIds)
  const setSelectedShelterId = useWorkspace((s) => s.setSelectedShelterId)

  const [activeLayers, setActiveLayers] = useState<string[]>(BASE_LAYERS)
  const [regionMenuOpen, setRegionMenuOpen] = useState(false)
  const [evidenceResultId, setEvidenceResultId] = useState<string | null>(null)
  const [snapshotView, setSnapshotView] = useState<'baseline' | 'damaged' | 'recovered'>('recovered')

  const regionMenuRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    setActiveLayers(BASE_LAYERS)
  }, [regionId])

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

  const assessTurn = latestTurn(messages, isAssessTurn)
  const recoveryTurn = latestTurn(messages, isRecoveryTurn)
  const greenfieldTurn = latestTurn(messages, isGreenfieldTurn)
  const lastCoreTurn = latestTurn(
    messages,
    (t) => isRecoveryTurn(t) || isStressTurn(t) || isAssessTurn(t) || isGreenfieldTurn(t),
  )
  const lastSpatialTurn = latestTurn(messages, (t) => turnStage(t) !== null)
  const activeSpatialStage = turnStage(lastSpatialTurn)

  const isFollowUpInterveneOnRecovery = Boolean(
    activeSpatialStage === 'recover'
    && recoveryTurn
    && lastCoreTurn?.turn_id === recoveryTurn.turn_id
    && lastSpatialTurn
    && lastSpatialTurn.turn_id !== recoveryTurn.turn_id
    && isOptimizeOrInterveneTurn(lastSpatialTurn)
    && (stressedShelterIds.length > 0 || /停用场所/.test(lastSpatialTurn.user_text ?? '')),
  )
  const isLatestRecovery = Boolean(
    activeSpatialStage === 'recover'
    && recoveryTurn
    && (
      lastSpatialTurn?.turn_id === recoveryTurn.turn_id
      || isFollowUpInterveneOnRecovery
    ),
  )
  const isLatestGreenfield = Boolean(
    activeSpatialStage === 'greenfield'
    && greenfieldTurn
    && lastSpatialTurn?.turn_id === greenfieldTurn.turn_id,
  )
  const isLatestIntervene = Boolean(
    activeSpatialStage === 'recover'
    && !isLatestRecovery
    && lastSpatialTurn
    && isOptimizeOrInterveneTurn(lastSpatialTurn),
  )

  const activeSpatialResultId = lastSpatialTurn?.result_id ?? activeResultId

  const resultLayersQuery = useQuery({
    queryKey: ['result-layers', sessionId, activeSpatialResultId],
    queryFn: () => api.resultLayers(sessionId!, activeSpatialResultId!),
    enabled: Boolean(sessionId && activeSpatialResultId),
    retry: false,
  })
  const recoveryLayersQuery = useQuery({
    queryKey: ['result-layers', sessionId, recoveryTurn?.result_id],
    queryFn: () => api.resultLayers(sessionId!, recoveryTurn!.result_id!),
    enabled: Boolean(sessionId && recoveryTurn?.result_id),
    retry: false,
  })
  const greenfieldLayersQuery = useQuery({
    queryKey: ['result-layers', sessionId, greenfieldTurn?.result_id],
    queryFn: () => api.resultLayers(sessionId!, greenfieldTurn!.result_id!),
    enabled: Boolean(sessionId && greenfieldTurn?.result_id),
    retry: false,
  })

  const effectiveLayers = useMemo(() => {
    if (!activeSpatialStage) return undefined
    if (activeSpatialStage === 'assess' || activeSpatialStage === 'damage') {
      return resultLayersQuery.data?.layers
    }
    if (activeSpatialStage === 'recover') {
      return (isLatestRecovery ? recoveryLayersQuery.data?.layers : undefined)
        ?? resultLayersQuery.data?.layers
    }
    if (activeSpatialStage === 'greenfield') {
      return greenfieldLayersQuery.data?.layers ?? resultLayersQuery.data?.layers
    }
    return resultLayersQuery.data?.layers
  }, [
    activeSpatialStage,
    greenfieldLayersQuery.data?.layers,
    isLatestRecovery,
    recoveryLayersQuery.data?.layers,
    resultLayersQuery.data?.layers,
  ])

  const resultsLayers = useMemo(() => {
    const primary = (isLatestGreenfield ? greenfieldLayersQuery.data?.layers : recoveryLayersQuery.data?.layers)
      ?? recoveryLayersQuery.data?.layers
      ?? greenfieldLayersQuery.data?.layers
      ?? resultLayersQuery.data?.layers
    const secondary = isLatestGreenfield
      ? recoveryLayersQuery.data?.layers
      : greenfieldLayersQuery.data?.layers
    if (!primary?.length) return secondary ?? resultLayersQuery.data?.layers
    if (!secondary?.length) return primary
    const seen = new Set(primary.map((l) => l.layer_id))
    const extra = secondary.filter((l) => !seen.has(l.layer_id))
    return extra.length ? [...primary, ...extra] : primary
  }, [greenfieldLayersQuery.data?.layers, isLatestGreenfield, recoveryLayersQuery.data?.layers, resultLayersQuery.data?.layers])

  const layerMap = useMemo(() => {
    const m: Record<string, NonNullable<typeof resultLayersQuery.data>['layers'][number]> = {}
    for (const l of effectiveLayers ?? []) m[l.layer_id] = l
    return m
  }, [effectiveLayers])

  const hasThreeState = Boolean(
    activeSpatialStage === 'recover'
    && isLatestRecovery
    && layerMap.shelter_utilization_baseline?.rows?.length
    && layerMap.shelter_utilization_damaged?.rows?.length
    && layerMap.shelter_utilization_recovered?.rows?.length,
  )

  useEffect(() => {
    if (hasThreeState) setSnapshotView('recovered')
  }, [recoveryTurn?.result_id, hasThreeState])

  const resultRows = useMemo(() => {
    if (!activeSpatialStage) return []
    if (hasThreeState) {
      if (snapshotView === 'baseline') return layerMap.shelter_utilization_baseline?.rows ?? []
      if (snapshotView === 'damaged') return layerMap.shelter_utilization_damaged?.rows ?? []
      return layerMap.shelter_utilization_recovered?.rows ?? []
    }
    return layerMap.shelter_utilization?.rows ?? []
  }, [activeSpatialStage, hasThreeState, layerMap, snapshotView])

  const proposedShelters = useMemo<ProposedShelterSite[]>(() => {
    const proposedLayer = layerMap.proposed_shelters
    const isGreenfieldView = activeSpatialStage === 'greenfield' && isLatestGreenfield
    const isGreenfieldBaseOverlay = (activeSpatialStage === 'damage' || activeSpatialStage === 'recover')
      && (
        proposedLayer?.variant === 'greenfield_base'
        || Boolean(lastSpatialTurn?.greenfield_base?.result_id)
      )
    if (!isGreenfieldView && !isGreenfieldBaseOverlay) return []

    const rawSites: ProposedShelterSite[] = Array.isArray(proposedLayer?.sites) && proposedLayer.sites.length > 0
      ? proposedLayer.sites
      : Array.isArray(proposedLayer?.rows) && proposedLayer.rows.length > 0
        ? (proposedLayer.rows as unknown as ProposedShelterSite[])
        : (greenfieldTurn?.greenfield?.proposed_sites ?? [])

    if (!isGreenfieldBaseOverlay || !resultRows.length) return rawSites

    const rowById = new Map<string, AssignmentRow>()
    for (const row of resultRows) {
      if (row.shelter_id) rowById.set(row.shelter_id, row)
    }
    return rawSites.map((site) => {
      const row = rowById.get(site.site_id)
      if (!row) return site
      const load = num(row.load_persons)
      const util = num(row.utilization)
      const nextServed = load !== null ? load : site.served_persons
      const nextUtil = util !== null
        ? util
        : (site.capacity_persons > 0 && load !== null ? load / site.capacity_persons : site.utilization)
      return {
        ...site,
        served_persons: nextServed,
        utilization: nextUtil,
      }
    })
  }, [activeSpatialStage, greenfieldTurn, isLatestGreenfield, lastSpatialTurn, layerMap, resultRows])

  const allKnownShelters = useMemo<ShelterRecord[]>(() => {
    const seen = new Set(shelters.map((s) => s.shelter_id))
    const extras: ShelterRecord[] = []
    const town = region?.town ?? ''
    const addSites = (sites?: ProposedShelterSite[] | null) => {
      if (!Array.isArray(sites)) return
      for (const site of sites) {
        if (!site?.site_id || seen.has(site.site_id)) continue
        seen.add(site.site_id)
        const isPerm = site.facility_type === 'permanent' || /^GF_PERM_/i.test(site.site_id)
        const cap = typeof site.capacity_persons === 'number' && Number.isFinite(site.capacity_persons) && site.capacity_persons > 0
          ? Math.round(site.capacity_persons)
          : (isPerm ? 5000 : 1800)
        extras.push({
          shelter_id: site.site_id,
          name: site.name || (isPerm ? `拟建永久避难所${site.site_id.replace(/\D+/g, '')}` : `拟建临时避难所${site.site_id.replace(/\D+/g, '')}`),
          address: site.nearest_community ? `${town}${site.nearest_community}周边拟建点位` : `${town}拟建避难所`,
          community: site.nearest_community ?? (isPerm ? '拟建永久避难所' : '拟建临时避难所'),
          capacity: cap,
          area_sqm: null,
          phone: null,
          capacity_level: isPerm ? 'high' : 'medium',
          lon: typeof site.lon === 'number' && Number.isFinite(site.lon) ? site.lon : 0,
          lat: typeof site.lat === 'number' && Number.isFinite(site.lat) ? site.lat : 0,
        })
      }
    }
    addSites(layerMap.proposed_shelters?.sites)
    if (Array.isArray(layerMap.proposed_shelters?.rows)) {
      addSites(layerMap.proposed_shelters.rows as unknown as ProposedShelterSite[])
    }
    const gfLayer = greenfieldLayersQuery.data?.layers.find((l) => l.layer_id === 'proposed_shelters')
    addSites(gfLayer?.sites)
    if (Array.isArray(gfLayer?.rows)) {
      addSites(gfLayer.rows as unknown as ProposedShelterSite[])
    }
    addSites(greenfieldTurn?.greenfield?.proposed_sites)
    return extras.length ? [...shelters, ...extras] : shelters
  }, [greenfieldLayersQuery.data?.layers, greenfieldTurn?.greenfield?.proposed_sites, layerMap.proposed_shelters, region?.town, shelters])

  const expandedShelterIds = useMemo(() => {
    if (activeSpatialStage !== 'recover') return []
    if (isLatestRecovery && recoveryTurn) {
      if (snapshotView !== 'recovered') return []
      return extractSelectedOptionIds(recoveryTurn)
    }
    if (isLatestIntervene && lastSpatialTurn) {
      return extractSelectedOptionIds(lastSpatialTurn)
    }
    return []
  }, [activeSpatialStage, isLatestIntervene, isLatestRecovery, lastSpatialTurn, recoveryTurn, snapshotView])

  // Real-data top-right KPI cards synchronized with active scenario / 3-state view
  const kpi = useMemo<FloatingKpisProps>(() => {
    const comp = recoveryTurn?.composite?.comparison
    const recBase = num(comp?.baseline?.served_demand)
    const recDmg = num(comp?.damaged?.served_demand)
    const recOpt = num(comp?.recovered?.optimized_served_demand)
    const recTotal = num(comp?.recovered?.total_demand) ?? num(comp?.baseline?.total_demand)

    if (isLatestRecovery && recoveryTurn && recOpt !== null && recDmg !== null) {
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

    if (isLatestGreenfield && greenfieldTurn?.greenfield) {
      const gf = greenfieldTurn.greenfield
      return {
        coverage: num(gf.final_coverage_ratio),
        served: num(gf.final_served_demand),
        total: num(gf.total_demand),
        delta: num(gf.added_served_demand),
        deltaTone: 'recovery',
        deltaLabel: '选址新增',
        deltaSub: `永久 ${gf.permanent_count} · 临时 ${gf.temporary_count}`,
        greenfieldMix: { permanent: gf.permanent_count, temporary: gf.temporary_count },
        stageLabel: '规划后',
        walkMin,
      }
    }

    if (isLatestIntervene && lastSpatialTurn) {
      const optServed = num(lastSpatialTurn.metrics?.optimized_served_demand)
      const baseServed = num(lastSpatialTurn.metrics?.served_demand)
      const total = num(lastSpatialTurn.metrics?.total_demand)
      const optCov = num(lastSpatialTurn.metrics?.optimized_coverage_ratio)
        ?? (optServed !== null && total ? optServed / total : num(lastSpatialTurn.metrics?.coverage_ratio))
      const gain = optServed !== null && baseServed !== null ? optServed - baseServed : null
      return {
        coverage: optCov,
        served: optServed ?? baseServed,
        total,
        delta: gain,
        deltaTone: gain !== null && gain > 0 ? 'recovery' : 'neutral',
        deltaLabel: '扩容新增',
        deltaSub: '瓶颈干预净增',
        stageLabel: '扩容后',
        walkMin,
      }
    }

    if (activeSpatialStage === 'damage' && lastSpatialTurn) {
      const dmgServed = num(lastSpatialTurn.metrics?.served_demand)
      const dmgTotal = num(lastSpatialTurn.metrics?.total_demand)
      const dmgCov = num(lastSpatialTurn.metrics?.coverage_ratio)
      const hasGfBase = Boolean(lastSpatialTurn.greenfield_base?.result_id)
      const baseServed = hasGfBase
        ? num(greenfieldTurn?.greenfield?.final_served_demand)
        : (num(assessTurn?.metrics?.served_demand) ?? recBase)
      const loss = baseServed !== null && dmgServed !== null ? -(baseServed - dmgServed) : null
      return {
        coverage: dmgCov,
        served: dmgServed,
        total: dmgTotal,
        delta: loss,
        deltaTone: loss !== null ? 'damage' : 'neutral',
        deltaLabel: '受灾变化',
        deltaSub: loss !== null ? (hasGfBase ? '含拟建停用损失' : '停用减少服务') : '受灾推演结果',
        stageLabel: '受灾后',
        walkMin,
      }
    }

    if (activeSpatialStage === 'assess' && lastSpatialTurn) {
      return {
        coverage: num(lastSpatialTurn.metrics?.coverage_ratio),
        served: num(lastSpatialTurn.metrics?.served_demand),
        total: num(lastSpatialTurn.metrics?.total_demand),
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
  }, [activeSpatialStage, assessTurn, greenfieldTurn, hasThreeState, isLatestGreenfield, isLatestIntervene, isLatestRecovery, lastSpatialTurn, recoveryTurn, snapshotView, walkMin])

  const regionOptions = useMemo(() => {
    const all = localRegions.data?.regions ?? []
    return all.map((item) => {
      const serviceRegion = cRegions.data?.regions.find((row) => row.region_id === item.region_id)
      return { ...item, enabled: serviceRegion?.enabled ?? true }
    })
  }, [cRegions.data?.regions, localRegions.data?.regions])

  const online = health.data?.status === 'ok'
  const ready = Boolean(online && sessionId && region?.enabled !== false)
  const hasResults = Boolean(lastSpatialTurn)

  const director = useDemoDirector({
    region,
    shelters,
    sessionId,
    ready,
    submitting: flow.submitting,
    onRun: flow.run,
    onFetchResultRows: fetchResultRows,
    setActiveLayers,
    setSnapshotView,
    setEvidenceResultId,
  })

  const quickStartRecovery = useCallback(async () => {
    if (!region || !ready || director.active || flow.submitting || !shelters.length) return
    const targetRegionId = region.region_id
    const ws = useWorkspace.getState()
    const wm = ws.walkMin
    const dr = ws.demandRatio
    const budget = BUDGET_PRESETS.find((b) => b.id === ws.budgetId)?.value ?? 12
    const effectiveUseBase = ws.greenfieldBaseManual
      ? ws.useGreenfieldBase
      : (Boolean(greenfieldTurn?.result_id) && !isDisasterCoveredByGreenfield(greenfieldTurn, ws.stressedShelterIds))
    const baseGfId = effectiveUseBase && greenfieldTurn?.result_id ? greenfieldTurn.result_id : null

    ws.setPage('plan')
    ws.setPlanTab('recover')

    let rows = resultRows
    if (!rows.length) {
      if (baseGfId) {
        rows = await fetchResultRows(baseGfId)
      } else {
        const baseTurn = await flow.run(buildAssessPrompt(region.town, wm, dr))
        if (!baseTurn || baseTurn.status !== 'SUCCEEDED' || useWorkspace.getState().regionId !== targetRegionId) return
        if (baseTurn.result_id) rows = await fetchResultRows(baseTurn.result_id)
      }
    }

    let damagedIds = ws.stressedShelterIds
    if (!damagedIds.length) {
      const target = pickMostLoadedShelter(shelters, rows)
      if (!target || useWorkspace.getState().regionId !== targetRegionId) return
      damagedIds = [target.shelter_id]
      useWorkspace.getState().setStressedShelterIds(damagedIds)
      useWorkspace.getState().flyTo(target.lon, target.lat, target.shelter_id, 14.5, { pitch: 52, bearing: -20, duration: 900 })
    }

    const finalWs = useWorkspace.getState()
    const finalUseBase = finalWs.greenfieldBaseManual
      ? finalWs.useGreenfieldBase
      : (Boolean(greenfieldTurn?.result_id) && !isDisasterCoveredByGreenfield(greenfieldTurn, damagedIds))
    const finalBaseGfId = finalUseBase && greenfieldTurn?.result_id ? greenfieldTurn.result_id : null

    const candidates = pickCandidates(shelters, damagedIds, rows)
    if (!candidates.length || useWorkspace.getState().regionId !== targetRegionId) return
    useWorkspace.getState().setRecoveryPlan({
      budget,
      damagedIds: [...damagedIds],
      candidates,
      walkMin: wm,
      demandRatio: dr,
    })
    const rawRecPrompt = buildRecoveryPrompt(region.town, damagedIds, budget, candidates, wm, dr, finalBaseGfId)
    const recPrompt = greenfieldTurn?.result_id && !finalUseBase
      ? rawRecPrompt.replace(/步行时间为(\d+(?:\.\d+)?)分钟。/, '步行时间为$1分钟，仅现状已建，不含新建。')
      : rawRecPrompt
    const rTurn = await flow.run(recPrompt)
    if (rTurn?.status === 'SUCCEEDED' && useWorkspace.getState().regionId === targetRegionId) {
      useWorkspace.getState().setSelectedShelterId(null)
      useWorkspace.getState().setPage('results')
    }
  }, [director.active, fetchResultRows, flow, greenfieldTurn, ready, region, resultRows, shelters])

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
            <svg width="26" height="26" viewBox="0 0 28 28" fill="none">
              <defs>
                <linearGradient id="dx-brand-bg" x1="14" y1="0" x2="14" y2="28" gradientUnits="userSpaceOnUse">
                  <stop offset="0%" stopColor="#1E293B" />
                  <stop offset="100%" stopColor="#0F172A" />
                </linearGradient>
              </defs>
              <rect width="28" height="28" rx="7.5" fill="url(#dx-brand-bg)" />
              <rect x="0.5" y="0.5" width="27" height="27" rx="7" stroke="#FFFFFF" strokeOpacity="0.14" strokeWidth="1" />
              <path d="M14 6.5V21.5M6.5 14H21.5" stroke="#FFFFFF" strokeWidth="1.4" strokeOpacity="0.38" strokeLinecap="round" />
              <circle cx="14" cy="14" r="3.4" fill="#FFFFFF" />
              <circle cx="19.6" cy="8.4" r="2.35" fill="#2F6BFF" stroke="#111827" strokeWidth="0.9" />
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
          className={`dx-demo-btn ${director.active ? 'is-active' : ''}`}
          disabled={!director.active && (!ready || !shelters.length || flow.submitting)}
          onClick={director.toggle}
          aria-pressed={director.active}
        >
          {director.active ? <><Square size={10} fill="currentColor" /> 停止演示</> : <><Play size={10} fill="currentColor" /> 演示模式</>}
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
            proposedShelters={proposedShelters}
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
              demoRunning={director.demoRunning}
              localError={flow.localError}
              resultRows={resultRows}
              baselineRows={layerMap.shelter_utilization_baseline?.rows}
              onRun={(prompt, options) => flow.run(prompt, options)}
              onFetchResultRows={fetchResultRows}
              onResetSession={resetSession}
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
            region={region}
            shelters={allKnownShelters}
            layers={resultsLayers}
            onOpenEvidence={(rid) => {
              setEvidenceResultId(rid)
              setEvidenceOpen(true)
            }}
            onQuickStartRecovery={ready && !director.active ? () => void quickStartRecovery() : undefined}
          />
        )}

        <AgentDock
          region={region}
          shelters={allKnownShelters}
          ready={ready}
          submitting={flow.submitting}
          demoRunning={director.demoRunning}
          localError={flow.localError}
          onRun={flow.run}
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
          shelters={allKnownShelters}
          sessionId={sessionId}
          resultId={evidenceResultId ?? activeResultId}
          resultRows={resultRows}
          onClose={() => setEvidenceOpen(false)}
        />
      )}

      <DemoDirectorBar controller={director} hasThreeState={hasThreeState} />
    </div>
  )
}
