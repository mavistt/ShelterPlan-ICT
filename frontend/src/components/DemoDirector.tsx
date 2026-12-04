import { useCallback, useEffect, useRef, useState, type MouseEvent } from 'react'
import {
  Check,
  CheckCircle2,
  ChevronDown,
  LoaderCircle,
  Pause,
  Play,
  RotateCcw,
  SkipForward,
  X,
} from 'lucide-react'
import type { AssignmentRow, RegionMetadata, ShelterRecord, TurnEnvelope } from '../api/types'
import { useWorkspace } from '../state/workspace'
import {
  BUDGET_PRESETS,
  buildAssessPrompt,
  buildRecoveryPrompt,
  buildStressPrompt,
  intFmt,
  isAssessTurn,
  isRecoveryTurn,
  latestTurn,
  num,
  parseOptionTier,
  parseOptionTierNum,
  pct,
  pickCandidates,
  pickMostLoadedShelter,
  pickTopLoadedShelters,
  stripOptionPrefix,
} from '../utils/plan'

export const BASE_LAYERS: readonly string[] = ['boundary', 'population_heatmap', 'shelter_capacity'] as const

export type DemoActNumber = 1 | 2 | 3 | 4 | 5 | 6
export type DemoSpeed = 1 | 1.6
export type DemoTone = 'blue' | 'vermilion' | 'pine'
export type DemoPhase = 'idle' | 'running' | 'paused' | 'completed'
export type SnapshotView = 'baseline' | 'damaged' | 'recovered'

export type DemoChapterMeta = {
  act: DemoActNumber
  code: string
  shortLabel: string
  title: string
  tone: DemoTone
}

export const DEMO_CHAPTERS: readonly DemoChapterMeta[] = [
  { act: 1, code: '01', shortLabel: '基线', title: '城市基线', tone: 'blue' },
  { act: 2, code: '02', shortLabel: '受灾', title: '受灾冲击', tone: 'vermilion' },
  { act: 3, code: '03', shortLabel: '寻优', title: '全局寻优', tone: 'pine' },
  { act: 4, code: '04', shortLabel: '三态', title: '三态演进', tone: 'pine' },
  { act: 5, code: '05', shortLabel: '助手', title: '智能解读', tone: 'blue' },
  { act: 6, code: '06', shortLabel: '简报', title: '决策简报', tone: 'pine' },
] as const

export type DemoSubStage = {
  index: number
  total: number
  label: string
  pills?: readonly { label: string; tone: DemoTone }[]
}

export type DemoDirectorOptions = {
  region?: RegionMetadata
  shelters: ShelterRecord[]
  sessionId: string | null
  ready: boolean
  submitting: boolean
  onRun: (prompt: string, options?: { fresh?: boolean; signal?: AbortSignal }) => Promise<TurnEnvelope | null>
  onFetchResultRows: (resultId: string) => Promise<AssignmentRow[]>
  setActiveLayers: (layers: string[]) => void
  setSnapshotView: (view: SnapshotView) => void
  setEvidenceResultId: (resultId: string | null) => void
  /** Internal timing multiplier for deterministic fast unit tests (default: 1) */
  timingScale?: number
}

export type DemoDirectorController = {
  /** True while roadshow HUD is mounted (running, paused, or completed) */
  active: boolean
  /** True only while actively staging/paused (false when idle or completed so free exploration works) */
  demoRunning: boolean
  phase: DemoPhase
  act: DemoActNumber
  completedActs: DemoActNumber[]
  solving: boolean
  paused: boolean
  speed: DemoSpeed
  tone: DemoTone
  caption: string
  telemetry: string | null
  subStage: DemoSubStage | null
  /** Overall roadshow progress in [0, 1] */
  progress: number
  toggle: () => void
  jumpToAct: (act: DemoActNumber) => void
  replay: () => void
  togglePause: () => void
  nextAct: () => void
  toggleSpeed: () => void
  stop: () => void
}

type DirectorState = {
  phase: DemoPhase
  act: DemoActNumber
  completedActs: DemoActNumber[]
  solving: boolean
  paused: boolean
  speed: DemoSpeed
  tone: DemoTone
  caption: string
  telemetry: string | null
  subStage: DemoSubStage | null
  actFraction: number
}

const INITIAL_STATE: DirectorState = {
  phase: 'idle',
  act: 1,
  completedActs: [],
  solving: false,
  paused: false,
  speed: 1,
  tone: 'blue',
  caption: '',
  telemetry: null,
  subStage: null,
  actFraction: 0,
}

const TRI_STAGE_PILLS: readonly { label: string; tone: DemoTone }[] = [
  { label: '灾前', tone: 'blue' },
  { label: '受灾后', tone: 'vermilion' },
  { label: '恢复后', tone: 'pine' },
] as const

const BRIEFING_PILLS: readonly { label: string; tone: DemoTone }[] = [
  { label: '效果简报', tone: 'pine' },
  { label: '审计证明', tone: 'pine' },
] as const

const DEMO_DAMAGED_HUB_COUNT = 2

function setCandidatesExpandedSafe(open: boolean) {
  useWorkspace.getState().setCandidatesExpanded(open)
}

function getDemoBudgetPreset() {
  return BUDGET_PRESETS.find((b) => b.id === 'max')
    ?? BUDGET_PRESETS.find((b) => b.id === 'high')
    ?? BUDGET_PRESETS[BUDGET_PRESETS.length - 1]
}

function pickDemoDamagedShelters(
  shelters: ShelterRecord[],
  assessRows: AssignmentRow[],
  existingIds?: string[],
): ShelterRecord[] {
  if (existingIds && existingIds.length >= DEMO_DAMAGED_HUB_COUNT) {
    const matched = existingIds
      .map((id) => shelters.find((s) => s.shelter_id === id))
      .filter((s): s is ShelterRecord => Boolean(s))
    if (matched.length >= DEMO_DAMAGED_HUB_COUNT) return matched
  }
  const top = pickTopLoadedShelters(shelters, assessRows, DEMO_DAMAGED_HUB_COUNT)
  if (top.length) return top
  const fallback = pickMostLoadedShelter(shelters, assessRows)
  return fallback ? [fallback] : []
}

function buildPaddedBounds(
  points: ShelterRecord[],
  minPadLon = 0.0026,
  minPadLat = 0.002,
  padFactor = 0.24,
): [[number, number], [number, number]] {
  let minLon = Infinity
  let maxLon = -Infinity
  let minLat = Infinity
  let maxLat = -Infinity
  for (const p of points) {
    if (p.lon < minLon) minLon = p.lon
    if (p.lon > maxLon) maxLon = p.lon
    if (p.lat < minLat) minLat = p.lat
    if (p.lat > maxLat) maxLat = p.lat
  }
  const padLon = Math.max(minPadLon, (maxLon - minLon) * padFactor)
  const padLat = Math.max(minPadLat, (maxLat - minLat) * (padFactor + 0.06))
  return [
    [minLon - padLon, minLat - padLat],
    [maxLon + padLon, maxLat + padLat],
  ]
}

function summarizeSelectedOptions(rawOptionIds: string[]) {
  const uniqueShelterIds = [...new Set(rawOptionIds.map(stripOptionPrefix))]
  let tier1 = 0
  let tier2 = 0
  const tierByShelterId = new Map<string, 'Ⅰ档' | 'Ⅱ档'>()
  for (const rawId of rawOptionIds) {
    const sid = stripOptionPrefix(rawId)
    const tNum = parseOptionTierNum(rawId)
    const tLabel = parseOptionTier(rawId)
    if (tNum === 1) tier1 += 1
    else if (tNum === 2) tier2 += 1
    if (tLabel && (!tierByShelterId.has(sid) || tNum === 2)) {
      tierByShelterId.set(sid, tLabel)
    }
  }
  let tierSummary = ''
  if (tier2 > 0 && tier1 > 0) tierSummary = `${tier2}×Ⅱ档+${tier1}×Ⅰ档`
  else if (tier2 > 0) tierSummary = `${tier2}×Ⅱ档`
  else if (tier1 > 0) tierSummary = `${tier1}×Ⅰ档`
  return { uniqueShelterIds, tier1, tier2, tierSummary, tierByShelterId }
}

function shortShelterName(name: string, maxLen = 10): string {
  const cleaned = name
    .replace(/^广东省/, '')
    .replace(/^中山市/, '')
    .replace(/^(?:石岐街道|东区街道|小榄镇)/, '')
    .replace(/室内应急避护场所$|应急避难场所$|应急避护场所$/, '')
    .trim()
  const base = cleaned || name
  return base.length > maxLen ? `${base.slice(0, maxLen)}…` : base
}

function isEditableElement(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  const tag = target.tagName.toUpperCase()
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true
  if (target.isContentEditable) return true
  return Boolean(target.closest('input, textarea, select, [contenteditable="true"]'))
}

function addCompletedAct(list: DemoActNumber[], act: DemoActNumber): DemoActNumber[] {
  return list.includes(act) ? list : [...list, act].sort((a, b) => a - b)
}

export function useDemoDirector(options: DemoDirectorOptions): DemoDirectorController {
  const {
    region,
    shelters,
    sessionId,
    ready,
    submitting,
    onRun,
    onFetchResultRows,
    setActiveLayers,
    setSnapshotView,
    setEvidenceResultId,
    timingScale = 1,
  } = options

  const [state, setState] = useState<DirectorState>(INITIAL_STATE)

  // Live mutable refs so async act choreography never sees stale closures
  const stateRef = useRef<DirectorState>(INITIAL_STATE)
  const runIdRef = useRef(0)
  const abortRef = useRef<AbortController | null>(null)
  const pausedRef = useRef(false)
  const speedRef = useRef<DemoSpeed>(1)
  const submittingRef = useRef(submitting)
  const skipSignalRef = useRef(false)
  const wakeWaiterRef = useRef<(() => void) | null>(null)
  const latestOptionsRef = useRef({
    region,
    shelters,
    sessionId,
    ready,
    onRun,
    onFetchResultRows,
    setActiveLayers,
    setSnapshotView,
    setEvidenceResultId,
    timingScale,
  })

  // Cached real artifacts across acts in the current roadshow session
  const cacheRef = useRef<{
    assessTurn: TurnEnvelope | null
    assessRows: AssignmentRow[]
    damagedShelters: ShelterRecord[]
    stressTurn: TurnEnvelope | null
    recoveryTurn: TurnEnvelope | null
  }>({
    assessTurn: null,
    assessRows: [],
    damagedShelters: [],
    stressTurn: null,
    recoveryTurn: null,
  })

  latestOptionsRef.current = {
    region,
    shelters,
    sessionId,
    ready,
    onRun,
    onFetchResultRows,
    setActiveLayers,
    setSnapshotView,
    setEvidenceResultId,
    timingScale,
  }
  submittingRef.current = submitting

  const patchState = useCallback((patch: Partial<DirectorState> | ((prev: DirectorState) => DirectorState)) => {
    setState((prev) => {
      const next = typeof patch === 'function' ? patch(prev) : { ...prev, ...patch }
      stateRef.current = next
      return next
    })
  }, [])

  const wakeWaiter = useCallback(() => {
    const fn = wakeWaiterRef.current
    wakeWaiterRef.current = null
    fn?.()
  }, [])

  const restoreCleanStage = useCallback(() => {
    latestOptionsRef.current.setActiveLayers([...BASE_LAYERS])
    const ws = useWorkspace.getState()
    ws.setAgentOpen(false)
    ws.setEvidenceOpen(false)
    setCandidatesExpandedSafe(false)
  }, [])

  const stop = useCallback(() => {
    const wasActive = stateRef.current.phase !== 'idle' || abortRef.current !== null
    runIdRef.current += 1
    skipSignalRef.current = false
    pausedRef.current = false
    if (abortRef.current) {
      abortRef.current.abort()
      abortRef.current = null
    }
    wakeWaiter()
    if (wasActive) {
      restoreCleanStage()
    }
    patchState((prev) => ({
      ...INITIAL_STATE,
      speed: prev.speed,
    }))
  }, [patchState, restoreCleanStage, wakeWaiter])

  // Cleanly stop whenever region switches or component unmounts
  const prevRegionIdRef = useRef(region?.region_id)
  useEffect(() => {
    if (prevRegionIdRef.current !== region?.region_id) {
      prevRegionIdRef.current = region?.region_id
      cacheRef.current = {
        assessTurn: null,
        assessRows: [],
        damagedShelters: [],
        stressTurn: null,
        recoveryTurn: null,
      }
      stop()
    }
  }, [region?.region_id, stop])

  useEffect(() => () => { stop() }, [stop])

  const isAlive = useCallback((runId: number, signal: AbortSignal) => (
    runId === runIdRef.current && !signal.aborted
  ), [])

  /**
   * Speed-aware, pausable, abortable, skippable dwell timer.
   * Freezes indefinitely while paused, honors live speed changes (1x / 1.6x),
   * and updates `actFraction` smoothly for the HUD progress rail.
   */
  const waitDwell = useCallback(async (
    baseMs: number,
    runId: number,
    signal: AbortSignal,
    progressRange?: [number, number],
  ): Promise<'completed' | 'skipped' | 'aborted'> => {
    const scale = Math.max(0.001, latestOptionsRef.current.timingScale)
    const effectiveTargetMs = baseMs * scale
    if (!isAlive(runId, signal)) return 'aborted'
    if (effectiveTargetMs <= 0) {
      if (progressRange) patchState({ actFraction: progressRange[1] })
      return 'completed'
    }

    let accumulated = 0
    let lastTs = performance.now()

    while (accumulated < effectiveTargetMs) {
      if (!isAlive(runId, signal)) return 'aborted'
      if (skipSignalRef.current) {
        skipSignalRef.current = false
        if (progressRange) patchState({ actFraction: progressRange[1] })
        return 'skipped'
      }

      if (pausedRef.current) {
        await new Promise<void>((resolve) => {
          const onAbort = () => {
            wakeWaiterRef.current = null
            resolve()
          }
          signal.addEventListener('abort', onAbort, { once: true })
          wakeWaiterRef.current = () => {
            signal.removeEventListener('abort', onAbort)
            resolve()
          }
        })
        lastTs = performance.now()
        continue
      }

      const remainingReal = Math.max(12, Math.min(60, (effectiveTargetMs - accumulated) / speedRef.current))
      await new Promise<void>((resolve) => {
        const timer = window.setTimeout(() => {
          signal.removeEventListener('abort', onAbort)
          if (wakeWaiterRef.current === wake) wakeWaiterRef.current = null
          resolve()
        }, remainingReal)
        const onAbort = () => {
          window.clearTimeout(timer)
          if (wakeWaiterRef.current === wake) wakeWaiterRef.current = null
          resolve()
        }
        const wake = () => {
          window.clearTimeout(timer)
          signal.removeEventListener('abort', onAbort)
          resolve()
        }
        wakeWaiterRef.current = wake
        signal.addEventListener('abort', onAbort, { once: true })
      })

      if (!isAlive(runId, signal)) return 'aborted'
      const now = performance.now()
      if (!pausedRef.current) {
        const dt = Math.max(0, Math.min(250, now - lastTs))
        accumulated += dt * speedRef.current
      }
      lastTs = now

      if (progressRange) {
        const ratio = Math.min(1, accumulated / effectiveTargetMs)
        const frac = progressRange[0] + (progressRange[1] - progressRange[0]) * ratio
        patchState({ actFraction: frac })
      }
    }

    if (progressRange) patchState({ actFraction: progressRange[1] })
    return 'completed'
  }, [isAlive, patchState])

  /** Wait briefly if an aborted prior workflow call is still unwinding its finally block. */
  const waitForRunSlot = useCallback(async (runId: number, signal: AbortSignal): Promise<boolean> => {
    const deadline = Date.now() + 3000
    while (submittingRef.current && Date.now() < deadline) {
      if (!isAlive(runId, signal)) return false
      await new Promise<void>((resolve) => {
        const t = window.setTimeout(resolve, 35)
        const onAbort = () => {
          window.clearTimeout(t)
          resolve()
        }
        signal.addEventListener('abort', onAbort, { once: true })
      })
    }
    return isAlive(runId, signal) && !submittingRef.current
  }, [isAlive])

  const runLiveTurn = useCallback(async (
    prompt: string,
    opts: { fresh: boolean; runId: number; signal: AbortSignal },
  ): Promise<TurnEnvelope | null> => {
    const ok = await waitForRunSlot(opts.runId, opts.signal)
    if (!ok) return null
    return latestOptionsRef.current.onRun(prompt, { fresh: opts.fresh, signal: opts.signal })
  }, [waitForRunSlot])

  /** Ensure we have a real baseline assessment + rows (used if jumping straight to Act 02/03+). */
  const ensureAssessReady = useCallback(async (
    runId: number,
    signal: AbortSignal,
    actForBanner: DemoActNumber,
    toneForBanner: DemoTone,
  ): Promise<{ turn: TurnEnvelope | null; rows: AssignmentRow[] }> => {
    const { region: reg, onFetchResultRows: fetchRows } = latestOptionsRef.current
    if (!reg) return { turn: null, rows: [] }
    const ws = useWorkspace.getState()
    const existing = cacheRef.current.assessTurn ?? latestTurn(ws.messages, isAssessTurn)
    if (existing) {
      let rows = cacheRef.current.assessRows
      if (!rows.length && existing.result_id) {
        rows = await fetchRows(existing.result_id)
        if (!isAlive(runId, signal)) return { turn: null, rows: [] }
        cacheRef.current.assessRows = rows
      }
      cacheRef.current.assessTurn = existing
      return { turn: existing, rows }
    }

    patchState({
      act: actForBanner,
      tone: toneForBanner,
      solving: true,
      caption: `正在补齐 ${reg.town} 现状基线，以识别高负载核心场所…`,
      telemetry: `${ws.walkMin} 分钟步行`,
    })
    const aTurn = await runLiveTurn(buildAssessPrompt(reg.town, ws.walkMin, ws.demandRatio), {
      fresh: true,
      runId,
      signal,
    })
    if (!isAlive(runId, signal) || !aTurn || aTurn.status !== 'SUCCEEDED') {
      return { turn: null, rows: [] }
    }
    const rows = aTurn.result_id ? await fetchRows(aTurn.result_id) : []
    if (!isAlive(runId, signal)) return { turn: null, rows: [] }
    cacheRef.current.assessTurn = aTurn
    cacheRef.current.assessRows = rows
    return { turn: aTurn, rows }
  }, [isAlive, patchState, runLiveTurn])

  /** Ensure we have a real composite recovery turn (used when jumping straight to Act 04/05/06). */
  const ensureRecoveryReady = useCallback(async (
    runId: number,
    signal: AbortSignal,
    actForBanner: DemoActNumber,
    toneForBanner: DemoTone,
  ): Promise<TurnEnvelope | null> => {
    const { region: reg, shelters: list, onFetchResultRows: fetchRows } = latestOptionsRef.current
    if (!reg || !list.length) return null
    const ws = useWorkspace.getState()
    const existing = cacheRef.current.recoveryTurn ?? latestTurn(ws.messages, isRecoveryTurn)
    if (existing) {
      cacheRef.current.recoveryTurn = existing
      if (!ws.stressedShelterIds.length && ws.recoveryPlan?.damagedIds?.length) {
        ws.setStressedShelterIds(ws.recoveryPlan.damagedIds)
      }
      if (existing.result_id) {
        await fetchRows(existing.result_id)
        if (!isAlive(runId, signal)) return null
      }
      return existing
    }

    // Need to run multi-hub multi-tier recovery cleanly before showcasing Acts 04/05/06
    let assessRows = cacheRef.current.assessRows
    if (!assessRows.length) {
      const { rows } = await ensureAssessReady(runId, signal, actForBanner, toneForBanner)
      if (!isAlive(runId, signal)) return null
      assessRows = rows
    }

    let damagedShelters = cacheRef.current.damagedShelters
    if (!damagedShelters.length) {
      damagedShelters = pickDemoDamagedShelters(list, assessRows, ws.stressedShelterIds)
      cacheRef.current.damagedShelters = damagedShelters
    }
    if (!damagedShelters.length) return null

    const demoPreset = getDemoBudgetPreset()
    const damagedIds = damagedShelters.map((s) => s.shelter_id)
    const candidates = pickCandidates(list, damagedIds, assessRows)
    if (!candidates.length) return null

    const { walkMin: wm, demandRatio: dr } = useWorkspace.getState()
    ws.setStressedShelterIds(damagedIds)
    ws.setBudgetId(demoPreset.id)
    ws.setRecoveryPlan({
      budget: demoPreset.value,
      damagedIds,
      candidates,
      walkMin: wm,
      demandRatio: dr,
    })

    patchState({
      act: actForBanner,
      tone: toneForBanner,
      solving: true,
      caption: `正在准备 ${damagedIds.length} 处双核受灾分档恢复方案（预算 ${demoPreset.value} 单位），随后进入本章…`,
      telemetry: `自动求解 · ${demoPreset.value} 单位`,
    })

    const rTurn = await runLiveTurn(
      buildRecoveryPrompt(reg.town, damagedIds, demoPreset.value, candidates, wm, dr),
      { fresh: true, runId, signal },
    )
    if (!isAlive(runId, signal) || !rTurn || rTurn.status !== 'SUCCEEDED') return null
    if (rTurn.result_id) {
      await fetchRows(rTurn.result_id)
      if (!isAlive(runId, signal)) return null
    }
    cacheRef.current.recoveryTurn = rTurn
    // Allow App.tsx's hasThreeState effect to settle cleanly before stepping snapshotView
    await waitDwell(120, runId, signal)
    return isAlive(runId, signal) ? rTurn : null
  }, [ensureAssessReady, isAlive, patchState, runLiveTurn, waitDwell])

  // ==================== ACT 01 · 城市基线 ====================
  const executeAct1 = useCallback(async (
    runId: number,
    signal: AbortSignal,
    resetMessages: boolean,
  ): Promise<boolean> => {
    const {
      region: reg,
      onFetchResultRows: fetchRows,
      setActiveLayers: updateLayers,
    } = latestOptionsRef.current
    if (!reg) return false

    const ws = useWorkspace.getState()
    const { walkMin: wm, demandRatio: dr } = ws

    ws.setPage('plan')
    ws.setPlanTab('assess')
    ws.setIs3D(true)
    ws.setSelectedShelterId(null)
    ws.setStressedShelterIds([])
    ws.setAgentOpen(false)
    ws.setEvidenceOpen(false)
    setCandidatesExpandedSafe(false)
    updateLayers([...BASE_LAYERS])

    if (resetMessages) {
      ws.clearSessionMessages()
      cacheRef.current = {
        assessTurn: null,
        assessRows: [],
        damagedShelters: [],
        stressTurn: null,
        recoveryTurn: null,
      }
    }

    ws.flyToOverview({ pitch: 52, bearing: -22, duration: 950 })

    patchState({
      phase: pausedRef.current ? 'paused' : 'running',
      act: 1,
      tone: 'blue',
      solving: true,
      subStage: null,
      actFraction: 0.12,
      caption: `现状评估：测算 ${reg.town} ${wm} 分钟步行可达（${Math.round(dr * 100)}% 需求）…`,
      telemetry: `${wm} 分 · ${Math.round(dr * 100)}% 需求`,
    })

    if ((await waitDwell(420, runId, signal, [0.12, 0.25])) === 'aborted') return false

    const aTurn = await runLiveTurn(buildAssessPrompt(reg.town, wm, dr), {
      fresh: true,
      runId,
      signal,
    })
    if (!isAlive(runId, signal) || !aTurn || aTurn.status !== 'SUCCEEDED') return false

    const assessRows = aTurn.result_id ? await fetchRows(aTurn.result_id) : []
    if (!isAlive(runId, signal)) return false

    cacheRef.current.assessTurn = aTurn
    cacheRef.current.assessRows = assessRows

    // Reveal real spatial coverage & blind-spot layers + smooth 3D orbital camera glide
    const covLayer = `coverage_${wm}min`
    const gapLayer = `access_gaps_${wm}min`
    const revealLayers = [...BASE_LAYERS, covLayer, gapLayer]
    updateLayers(revealLayers)
    useWorkspace.getState().setMapCamera({
      bearing: 8,
      zoom: 13.5,
      pitch: 54,
      duration: 1500,
    })

    const cov = num(aTurn.metrics?.coverage_ratio)
    const srv = num(aTurn.metrics?.served_demand)
    patchState({
      solving: false,
      actFraction: 0.55,
      caption: cov !== null && srv !== null
        ? `现状评估：覆盖 ${pct(cov)}（${intFmt.format(srv)} 人），展开 ${wm} 分钟可达圈与步行盲区`
        : `现状评估完成：已叠加 ${wm} 分钟步行可达圈与服务盲区`,
      telemetry: cov !== null && srv !== null
        ? `覆盖 ${pct(cov)} · ${intFmt.format(srv)} 人`
        : `${wm} 分钟可达层`,
    })

    const dwell = await waitDwell(2350, runId, signal, [0.55, 1])
    // Always restore clean base layers when leaving Act 01
    updateLayers([...BASE_LAYERS])
    if (dwell === 'aborted') return false

    patchState((prev) => ({
      ...prev,
      completedActs: addCompletedAct(prev.completedActs, 1),
    }))
    return true
  }, [isAlive, patchState, runLiveTurn, waitDwell])

  // ==================== ACT 02 · 受灾冲击（双核并发） ====================
  const executeAct2 = useCallback(async (
    runId: number,
    signal: AbortSignal,
  ): Promise<boolean> => {
    const {
      region: reg,
      shelters: list,
      onFetchResultRows: fetchRows,
      setActiveLayers: updateLayers,
    } = latestOptionsRef.current
    if (!reg || !list.length) return false

    updateLayers([...BASE_LAYERS])
    const ws = useWorkspace.getState()
    ws.setPage('plan')
    ws.setPlanTab('damage')
    ws.setIs3D(true)
    ws.setAgentOpen(false)
    ws.setEvidenceOpen(false)
    setCandidatesExpandedSafe(false)

    patchState({
      phase: pausedRef.current ? 'paused' : 'running',
      act: 2,
      tone: 'vermilion',
      solving: false,
      subStage: null,
      actFraction: 0.08,
      caption: '受灾冲击：定位全区承载压力最高的核心避难枢纽…',
      telemetry: null,
    })

    const { turn: baseTurn, rows: assessRows } = await ensureAssessReady(runId, signal, 2, 'vermilion')
    if (!isAlive(runId, signal)) return false

    const damagedShelters = pickDemoDamagedShelters(list, assessRows)
    if (!damagedShelters.length) return false
    cacheRef.current.damagedShelters = damagedShelters
    const damagedIds = damagedShelters.map((s) => s.shelter_id)
    const primaryHub = damagedShelters[0]
    const secondaryHub = damagedShelters[1] ?? null

    // Beat 2a: Frame BOTH high-load hubs cleanly in 3D + open Shelter Card on primary hub
    const { walkMin: wm, demandRatio: dr } = useWorkspace.getState()
    if (damagedShelters.length >= 2) {
      useWorkspace.getState().setSelectedShelterId(primaryHub.shelter_id)
      useWorkspace.getState().setMapCamera({
        bounds: buildPaddedBounds(damagedShelters, 0.0028, 0.0022, 0.28),
        zoom: 14.35,
        pitch: 54,
        bearing: -24,
        duration: 1050,
      })
    } else {
      useWorkspace.getState().flyTo(primaryHub.lon, primaryHub.lat, primaryHub.shelter_id, 14.85, {
        pitch: 55,
        bearing: -26,
        duration: 1050,
      })
    }
    patchState({
      solving: false,
      actFraction: 0.24,
      caption: secondaryHub
        ? `双核受灾：锁定高负载双核「${shortShelterName(primaryHub.name, 8)}」「${shortShelterName(secondaryHub.name, 8)}」…`
        : `受灾冲击：近景查看满载核心「${shortShelterName(primaryHub.name)}」100% 负荷状态…`,
      telemetry: secondaryHub ? `双核并发 · ${damagedIds.length} 处` : shortShelterName(primaryHub.name),
    })

    if ((await waitDwell(1300, runId, signal, [0.24, 0.44])) === 'aborted') return false

    // Beat 2b: Knock out BOTH high-load hubs simultaneously -> dual crimson 3D beacons + compound stress_test
    useWorkspace.getState().setStressedShelterIds(damagedIds)
    patchState({
      solving: true,
      actFraction: 0.5,
      caption: secondaryHub
        ? `双核并发：同时停用 ${damagedIds.length} 处高负载核心，推演全区复合冲击…`
        : `受灾模拟：停用「${shortShelterName(primaryHub.name)}」，推演突发失效对全区的影响…`,
      telemetry: `停用 ${damagedIds.length} 处核心`,
    })

    const sTurn = await runLiveTurn(buildStressPrompt(reg.town, damagedIds, wm, dr), {
      fresh: true,
      runId,
      signal,
    })
    if (!isAlive(runId, signal) || !sTurn || sTurn.status !== 'SUCCEEDED') return false

    if (sTurn.result_id) {
      await fetchRows(sTurn.result_id)
      if (!isAlive(runId, signal)) return false
    }
    cacheRef.current.stressTurn = sTurn

    const baseSrv = num(baseTurn?.metrics?.served_demand)
    const stressSrv = num(sTurn.metrics?.served_demand)
    const loss = baseSrv !== null && stressSrv !== null ? Math.max(0, baseSrv - stressSrv) : null

    patchState({
      solving: false,
      actFraction: 0.66,
      caption: loss !== null
        ? secondaryHub
          ? `双核受灾：${damagedIds.length} 处核心并发停用，全区服务骤降 ${intFmt.format(loss)} 人`
          : `受灾冲击：停用「${shortShelterName(primaryHub.name)}」导致服务减少 ${intFmt.format(loss)} 人`
        : `双核受灾：已标注 ${damagedIds.length} 处停用核心与周边承压分布`,
      telemetry: loss !== null
        ? `${damagedIds.length} 处停用 · −${intFmt.format(loss)} 人`
        : `${damagedIds.length} 处冲击已推演`,
    })

    // Hold generously so 1,050ms dual crimson beacons + hollow base ripples + rolling callouts register
    const dwell = await waitDwell(2750, runId, signal, [0.66, 1])
    if (dwell === 'aborted') return false

    patchState((prev) => ({
      ...prev,
      completedActs: addCompletedAct(prev.completedActs, 2),
    }))
    return true
  }, [ensureAssessReady, isAlive, patchState, runLiveTurn, waitDwell])

  // ==================== ACT 03 · 全局寻优（多点分档） ====================
  const executeAct3 = useCallback(async (
    runId: number,
    signal: AbortSignal,
  ): Promise<boolean> => {
    const {
      region: reg,
      shelters: list,
      onFetchResultRows: fetchRows,
      setActiveLayers: updateLayers,
    } = latestOptionsRef.current
    if (!reg || !list.length) return false

    updateLayers([...BASE_LAYERS])
    const ws = useWorkspace.getState()
    ws.setPage('plan')
    ws.setIs3D(true)
    ws.setSelectedShelterId(null)
    ws.setAgentOpen(false)
    ws.setEvidenceOpen(false)
    ws.setPlanTab('recover')

    // Ensure baseline rows so pickCandidates ranks saturated local-catchment sites accurately
    let assessRows = cacheRef.current.assessRows
    if (!assessRows.length) {
      const { rows } = await ensureAssessReady(runId, signal, 3, 'pine')
      if (!isAlive(runId, signal)) return false
      assessRows = rows
    }

    let damagedShelters = cacheRef.current.damagedShelters
    if (!damagedShelters.length) {
      damagedShelters = pickDemoDamagedShelters(list, assessRows, ws.stressedShelterIds)
      cacheRef.current.damagedShelters = damagedShelters
    }
    if (!damagedShelters.length) return false

    const demoPreset = getDemoBudgetPreset()
    const damagedIds = damagedShelters.map((s) => s.shelter_id)
    const candidates = pickCandidates(list, damagedIds, assessRows)
    if (!candidates.length) return false
    const siteCount = new Set(candidates.map((c) => c.shelterId)).size

    const { walkMin: wm, demandRatio: dr } = useWorkspace.getState()
    useWorkspace.getState().setStressedShelterIds(damagedIds)
    useWorkspace.getState().setBudgetId(demoPreset.id)
    useWorkspace.getState().setRecoveryPlan({
      budget: demoPreset.value,
      damagedIds,
      candidates,
      walkMin: wm,
      demandRatio: dr,
    })
    // Auto-expand 「查看候选扩容方案」 in left panel to reveal the 5-site × Ⅰ档/Ⅱ档 combinatorial pool
    setCandidatesExpandedSafe(true)
    useWorkspace.getState().flyToOverview({ pitch: 50, bearing: -14, duration: 900 })

    patchState({
      phase: pausedRef.current ? 'paused' : 'running',
      act: 3,
      tone: 'pine',
      solving: true,
      subStage: null,
      actFraction: 0.16,
      caption: `全局寻优：展开 ${siteCount} 处 ${candidates.length} 项分档候选，预算 ${demoPreset.value} 单位求解…`,
      telemetry: `预算 ${demoPreset.value} · ${candidates.length} 项候选`,
    })

    if ((await waitDwell(620, runId, signal, [0.16, 0.3])) === 'aborted') return false

    const rTurn = await runLiveTurn(
      buildRecoveryPrompt(reg.town, damagedIds, demoPreset.value, candidates, wm, dr),
      { fresh: true, runId, signal },
    )
    if (!isAlive(runId, signal) || !rTurn || rTurn.status !== 'SUCCEEDED') return false

    if (rTurn.result_id) {
      await fetchRows(rTurn.result_id)
      if (!isAlive(runId, signal)) return false
    }
    cacheRef.current.recoveryTurn = rTurn

    const comp = rTurn.composite?.comparison
    const recOpt = num(comp?.recovered?.optimized_served_demand)
    const recDmg = num(comp?.damaged?.served_demand)
    const recGain = recOpt !== null && recDmg !== null ? Math.max(0, recOpt - recDmg) : null
    const rawSelectedIds = comp?.selected_option_ids ?? comp?.recovered?.selected_option_ids ?? []
    const { uniqueShelterIds: expIds, tierSummary } = summarizeSelectedOptions(rawSelectedIds)
    const greedy = comp?.greedy_comparison ?? rTurn.greedy_comparison
    const greedyServed = num(greedy?.greedy_served_demand) ?? num(greedy?.served_demand)
    const mipServed = num(greedy?.mip_served_demand) ?? (greedy ? recOpt : null)
    const greedyGap = num(greedy?.served_demand_gap)
      ?? (greedy?.status !== 'unavailable' && mipServed !== null && greedyServed !== null
        ? Math.max(0, Math.round(mipServed - greedyServed))
        : null)

    const comboText = tierSummary || `${expIds.length} 处`
    // Fold the candidate disclosure once the optimal solution lands so the +3,560 summary card sits 100% unclipped at 900p
    setCandidatesExpandedSafe(false)
    patchState({
      solving: false,
      actFraction: 0.72,
      caption: recGain !== null
        ? `全局寻优：优选 ${comboText} 组合，净增 +${intFmt.format(recGain)} 人${
          greedyGap !== null && greedyGap > 0 ? `（超贪心 +${intFmt.format(greedyGap)}）` : ''
        }`
        : `全局寻优：已选出 ${expIds.length} 处分档松绿扩容组合`,
      telemetry: recGain !== null
        ? `+${intFmt.format(recGain)} 人 · ${expIds.length} 处扩容`
        : `${expIds.length} 处最优扩容`,
    })

    const dwell = await waitDwell(2050, runId, signal, [0.72, 1])
    if (dwell === 'aborted') return false

    patchState((prev) => ({
      ...prev,
      completedActs: addCompletedAct(prev.completedActs, 3),
    }))
    return true
  }, [ensureAssessReady, isAlive, patchState, runLiveTurn, waitDwell])

  // ==================== ACT 04 · 三态演进（多点分档天际线） ====================
  const executeAct4 = useCallback(async (
    runId: number,
    signal: AbortSignal,
  ): Promise<boolean> => {
    const {
      shelters: list,
      setActiveLayers: updateLayers,
      setSnapshotView: updateSnapshot,
    } = latestOptionsRef.current
    if (!list.length) return false

    updateLayers([...BASE_LAYERS])
    const ws = useWorkspace.getState()
    ws.setPage('plan')
    ws.setPlanTab('recover')
    ws.setIs3D(true)
    ws.setAgentOpen(false)
    ws.setEvidenceOpen(false)
    ws.setSelectedShelterId(null)
    // Collapse Act 03's candidate pool so the full +3,560 recovery summary card stays unclipped in left panel
    setCandidatesExpandedSafe(false)

    const rTurn = await ensureRecoveryReady(runId, signal, 4, 'pine')
    if (!isAlive(runId, signal) || !rTurn) return false

    const comp = rTurn.composite?.comparison
    const baseSrv = num(comp?.baseline?.served_demand)
    const dmgSrv = num(comp?.damaged?.served_demand)
    const recSrv = num(comp?.recovered?.optimized_served_demand)
    const loss = baseSrv !== null && dmgSrv !== null ? Math.max(0, baseSrv - dmgSrv) : null
    const gain = recSrv !== null && dmgSrv !== null ? Math.max(0, recSrv - dmgSrv) : null
    const rawSelectedIds = comp?.selected_option_ids ?? comp?.recovered?.selected_option_ids ?? []
    const { uniqueShelterIds: expIds, tierByShelterId } = summarizeSelectedOptions(rawSelectedIds)
    const damagedIds = useWorkspace.getState().stressedShelterIds.length
      ? useWorkspace.getState().stressedShelterIds
      : useWorkspace.getState().recoveryPlan?.damagedIds ?? []

    // Frame ALL damaged hubs + ALL expanded pine-crown towers cleanly using padded bounds
    const focusPts = list.filter((s) => damagedIds.includes(s.shelter_id) || expIds.includes(s.shelter_id))
    if (focusPts.length >= 2) {
      useWorkspace.getState().setMapCamera({
        bounds: buildPaddedBounds(focusPts, 0.0028, 0.0022, 0.26),
        zoom: 14.1,
        pitch: 53,
        bearing: 24,
        duration: 1100,
      })
    } else if (focusPts.length === 1) {
      useWorkspace.getState().flyTo(focusPts[0].lon, focusPts[0].lat, undefined, 14.25, {
        pitch: 53,
        bearing: 24,
        duration: 1100,
      })
    }

    // Step 1/3: 灾前 (baseline) — generous dwell for 1,050ms 3D height morph & rolling numbers
    updateSnapshot('baseline')
    patchState({
      phase: pausedRef.current ? 'paused' : 'running',
      act: 4,
      tone: 'blue',
      solving: false,
      actFraction: 0.05,
      subStage: { index: 1, total: 3, label: '灾前', pills: TRI_STAGE_PILLS },
      caption: baseSrv !== null
        ? `灾前基线：全区平稳服务 ${intFmt.format(baseSrv)} 人`
        : '三态演进 · 灾前基线：全区避难设施常态运行',
      telemetry: null,
    })
    if ((await waitDwell(2150, runId, signal, [0.05, 0.34])) === 'aborted') return false

    // Step 2/3: 受灾后 (damaged) — let dual crimson lighthouses rise + hollow base ripples play out
    updateSnapshot('damaged')
    patchState({
      tone: 'vermilion',
      subStage: { index: 2, total: 3, label: '受灾后', pills: TRI_STAGE_PILLS },
      caption: baseSrv !== null && dmgSrv !== null && loss !== null
        ? `灾前 ${intFmt.format(baseSrv)} → ${damagedIds.length > 1 ? '双核受灾' : '受灾后'} ${intFmt.format(dmgSrv)} 人（−${intFmt.format(loss)}）`
        : '三态演进 · 受灾后：核心枢纽并发停用，周边负载骤增',
      telemetry: null,
    })
    if ((await waitDwell(2250, runId, signal, [0.34, 0.62])) === 'aborted') return false

    // Step 3/3: 恢复后 (recovered) — let multi-tier pine-crown towers rise + rolling tier callouts shine
    updateSnapshot('recovered')
    patchState({
      tone: 'pine',
      subStage: { index: 3, total: 3, label: '恢复后', pills: TRI_STAGE_PILLS },
      caption: baseSrv !== null && dmgSrv !== null && recSrv !== null && gain !== null
        ? `灾前 ${intFmt.format(baseSrv)} → 受灾 ${intFmt.format(dmgSrv)} → 恢复 ${intFmt.format(recSrv)} 人（+${intFmt.format(gain)}）`
        : '三态演进 · 恢复后：多点分档松绿双环扩容冠顶即时承接疏散缺口',
      telemetry: null,
    })
    if ((await waitDwell(2500, runId, signal, [0.62, 0.84])) === 'aborted') return false

    // Spotlight the flagship expanded shelter (preferring top-ranked Ⅱ档 deep-expansion tower in solver order)
    const shelterById = new Map(list.map((s) => [s.shelter_id, s]))
    const expShelters = expIds
      .map((id) => shelterById.get(id))
      .filter((s): s is ShelterRecord => Boolean(s))
    const expShelter = expShelters.find((s) => tierByShelterId.get(s.shelter_id) === 'Ⅱ档') ?? expShelters[0]
    if (expShelter) {
      const spotTier = tierByShelterId.get(expShelter.shelter_id) ?? null
      useWorkspace.getState().setSelectedShelterId(expShelter.shelter_id)
      // Gentle orbital ease without zooming in so all 6 hero beacons & pills stay unobstructed below top-right KPIs
      useWorkspace.getState().setMapCamera({
        pitch: 53,
        bearing: 28,
        duration: 820,
      })
      patchState({
        subStage: null,
        caption: `扩容特写：「${shortShelterName(expShelter.name, 9)}」${spotTier ? `${spotTier}松绿双环扩容` : '松绿双环扩容'}，承接周边疏散人群`,
        telemetry: `${spotTier ? `${spotTier} · ` : '扩容 · '}${shortShelterName(expShelter.name, 8)}`,
      })
      const spot = await waitDwell(1750, runId, signal, [0.84, 1])
      useWorkspace.getState().setSelectedShelterId(null)
      if (spot === 'aborted') return false
    } else {
      patchState({ actFraction: 1 })
    }

    patchState((prev) => ({
      ...prev,
      subStage: null,
      completedActs: addCompletedAct(prev.completedActs, 4),
    }))
    return true
  }, [ensureRecoveryReady, isAlive, patchState, waitDwell])

  // ==================== ACT 05 · 智能解读 ====================
  const executeAct5 = useCallback(async (
    runId: number,
    signal: AbortSignal,
  ): Promise<boolean> => {
    const {
      setActiveLayers: updateLayers,
      setSnapshotView: updateSnapshot,
    } = latestOptionsRef.current

    updateLayers([...BASE_LAYERS])
    const ws = useWorkspace.getState()
    ws.setPage('plan')
    ws.setSelectedShelterId(null)
    ws.setEvidenceOpen(false)
    setCandidatesExpandedSafe(false)

    const rTurn = await ensureRecoveryReady(runId, signal, 5, 'blue')
    if (!isAlive(runId, signal) || !rTurn) return false

    updateSnapshot('recovered')
    useWorkspace.getState().setAgentOpen(true)

    patchState({
      phase: pausedRef.current ? 'paused' : 'running',
      act: 5,
      tone: 'blue',
      solving: true,
      subStage: null,
      actFraction: 0.14,
      caption: '智能解读：助手实时追问「解释一下刚才的结果」…',
      telemetry: '保留恢复上下文',
    })

    if ((await waitDwell(480, runId, signal, [0.14, 0.28])) === 'aborted') {
      useWorkspace.getState().setAgentOpen(false)
      return false
    }

    // Real follow-up with fresh: false so Module C explains the exact recovery plan
    const eTurn = await runLiveTurn('解释一下刚才的结果', {
      fresh: false,
      runId,
      signal,
    })
    if (!isAlive(runId, signal)) {
      useWorkspace.getState().setAgentOpen(false)
      return false
    }

    const durSec = typeof eTurn?.timings?.run_ms === 'number'
      ? `${(eTurn.timings.run_ms / 1000).toFixed(1)}s`
      : null

    patchState({
      solving: false,
      actFraction: 0.55,
      caption: eTurn?.status === 'SUCCEEDED'
        ? '智能解读：已基于真实求解生成多点分档归因与地图联动'
        : '智能解读已返回：可随时在右下角助手继续追问',
      telemetry: durSec ? `助手 · ${durSec}` : '解读完成',
    })

    const dwell = await waitDwell(2800, runId, signal, [0.55, 1])
    // Cleanly minimize AgentDock when leaving Act 05
    useWorkspace.getState().setAgentOpen(false)
    if (dwell === 'aborted') return false

    patchState((prev) => ({
      ...prev,
      completedActs: addCompletedAct(prev.completedActs, 5),
    }))
    return true
  }, [ensureRecoveryReady, isAlive, patchState, runLiveTurn, waitDwell])

  // ==================== ACT 06 · 决策简报 ====================
  const executeAct6 = useCallback(async (
    runId: number,
    signal: AbortSignal,
  ): Promise<boolean> => {
    const {
      setActiveLayers: updateLayers,
      setSnapshotView: updateSnapshot,
      setEvidenceResultId: updateEvidenceId,
    } = latestOptionsRef.current

    updateLayers([...BASE_LAYERS])
    const ws = useWorkspace.getState()
    ws.setAgentOpen(false)
    ws.setEvidenceOpen(false)
    ws.setSelectedShelterId(null)
    setCandidatesExpandedSafe(false)

    const rTurn = await ensureRecoveryReady(runId, signal, 6, 'pine')
    if (!isAlive(runId, signal) || !rTurn) return false

    updateSnapshot('recovered')
    updateEvidenceId(rTurn.result_id ?? null)
    useWorkspace.getState().setPage('results')

    const comp = rTurn.composite?.comparison
    const recOpt = num(comp?.recovered?.optimized_served_demand)
    const recDmg = num(comp?.damaged?.served_demand)
    const recGain = recOpt !== null && recDmg !== null ? Math.max(0, recOpt - recDmg) : null
    const rawSelectedIds = comp?.selected_option_ids ?? comp?.recovered?.selected_option_ids ?? []
    const { tierSummary } = summarizeSelectedOptions(rawSelectedIds)
    const checks = rTurn.composite?.constraint_checks ?? []
    const passedCount = checks.filter((c) => c.passed).length
    const checkSummary = checks.length > 0 ? `${passedCount}/${checks.length}` : '全项'

    // Beat 6a: ② 效果 upgraded dual-visual bento + 5-bar WebGL 3D prism chart + multi-tier mechanism
    patchState({
      phase: pausedRef.current ? 'paused' : 'running',
      act: 6,
      tone: 'pine',
      solving: false,
      actFraction: 0.08,
      subStage: { index: 1, total: 2, label: '效果简报', pills: BRIEFING_PILLS },
      caption: recGain !== null
        ? `决策简报：${tierSummary ? `${tierSummary} ` : ''}净增 +${intFmt.format(recGain)} 人，呈现多维 3D 负载与全局寻优`
        : '决策简报：多维立体呈现多点分档恢复、3D 负载与全局寻优机理',
      telemetry: null,
    })
    if ((await waitDwell(2900, runId, signal, [0.08, 0.52])) === 'aborted') return false

    // Beat 6b: Open visionOS EvidenceDrawer highlighting 22/22 deterministic multi-tier audit proof
    useWorkspace.getState().setEvidenceOpen(true)
    patchState({
      subStage: { index: 2, total: 2, label: '审计证明', pills: BRIEFING_PILLS },
      caption: `确定性审计：${checkSummary} 条多点分档与预算约束零违约，支持原始 JSON 溯源`,
      telemetry: null,
    })
    const auditDwell = await waitDwell(2400, runId, signal, [0.52, 1])
    useWorkspace.getState().setEvidenceOpen(false)
    if (auditDwell === 'aborted') return false

    // Beat 6c: Land cleanly in finished / replayable state on ② 效果
    pausedRef.current = false
    patchState((prev) => ({
      ...prev,
      phase: 'completed',
      act: 6,
      tone: 'pine',
      solving: false,
      paused: false,
      subStage: null,
      actFraction: 1,
      completedActs: addCompletedAct(prev.completedActs, 6),
      caption: '路演完成 · 可点任意章节回看或自由探索',
      telemetry: recGain !== null ? `+${intFmt.format(recGain)} 人 · ${checkSummary} 校验` : `${checkSummary} 校验通过`,
    }))
    return true
  }, [ensureRecoveryReady, isAlive, patchState, waitDwell])

  const runSequenceFrom = useCallback(async (startAct: DemoActNumber, resetOnAct1: boolean) => {
    const { region: reg, shelters: list, sessionId: sid, ready: isReady } = latestOptionsRef.current
    if (!reg || !sid || !isReady || !list.length) return

    // Release focus from the topbar 演示模式 / 停止演示 button so Spacebar always pauses instead of stopping
    if (typeof document !== 'undefined' && document.activeElement instanceof HTMLButtonElement) {
      document.activeElement.blur()
    }

    // Abort any prior run cleanly
    runIdRef.current += 1
    const myRunId = runIdRef.current
    skipSignalRef.current = false
    pausedRef.current = false
    if (abortRef.current) {
      abortRef.current.abort()
    }
    const controller = new AbortController()
    abortRef.current = controller
    const { signal } = controller
    wakeWaiter()

    // Ensure clean base layers whenever switching acts
    latestOptionsRef.current.setActiveLayers([...BASE_LAYERS])

    // Seed initial HUD synchronously so role="status" appears immediately on click
    const startChapter = DEMO_CHAPTERS[startAct - 1]
    patchState((prev) => ({
      ...prev,
      phase: 'running',
      act: startAct,
      tone: startChapter.tone,
      paused: false,
      solving: startAct <= 3 || startAct === 5,
      subStage: null,
      actFraction: 0.04,
      completedActs: resetOnAct1 ? [] : prev.completedActs,
      caption: startAct === 1
        ? `现状评估：正在启动 ${reg.town} 6 幕全景路演导览…`
        : `${startChapter.title}：正在切换至第 ${startChapter.code} 幕…`,
      telemetry: null,
    }))

    try {
      const runners: Record<DemoActNumber, () => Promise<boolean>> = {
        1: () => executeAct1(myRunId, signal, resetOnAct1),
        2: () => executeAct2(myRunId, signal),
        3: () => executeAct3(myRunId, signal),
        4: () => executeAct4(myRunId, signal),
        5: () => executeAct5(myRunId, signal),
        6: () => executeAct6(myRunId, signal),
      }

      for (let current = startAct; current <= 6; current += 1) {
        if (!isAlive(myRunId, signal)) return
        const ok = await runners[current as DemoActNumber]()
        if (!ok || !isAlive(myRunId, signal)) return
      }
    } finally {
      if (abortRef.current === controller) {
        abortRef.current = null
        // If aborted or failed mid-act (not completed cleanly), restore clean base state
        if (stateRef.current.phase !== 'completed' && myRunId === runIdRef.current) {
          restoreCleanStage()
          patchState((prev) => ({
            ...INITIAL_STATE,
            speed: prev.speed,
          }))
        }
      }
    }
  }, [
    executeAct1,
    executeAct2,
    executeAct3,
    executeAct4,
    executeAct5,
    executeAct6,
    isAlive,
    patchState,
    restoreCleanStage,
    wakeWaiter,
  ])

  const toggle = useCallback(() => {
    if (stateRef.current.phase !== 'idle') {
      stop()
      return
    }
    if (submittingRef.current) return
    void runSequenceFrom(1, true)
  }, [runSequenceFrom, stop])

  const replay = useCallback(() => {
    void runSequenceFrom(1, true)
  }, [runSequenceFrom])

  const jumpToAct = useCallback((act: DemoActNumber) => {
    void runSequenceFrom(act, act === 1)
  }, [runSequenceFrom])

  const togglePause = useCallback(() => {
    const cur = stateRef.current
    if (cur.phase !== 'running' && cur.phase !== 'paused') return
    const nextPaused = !pausedRef.current
    pausedRef.current = nextPaused
    patchState({
      paused: nextPaused,
      phase: nextPaused ? 'paused' : 'running',
    })
    wakeWaiter()
  }, [patchState, wakeWaiter])

  const nextAct = useCallback(() => {
    const cur = stateRef.current
    if (cur.solving) return
    if (cur.phase !== 'running' && cur.phase !== 'paused') return
    if (cur.act < 6) {
      void runSequenceFrom((cur.act + 1) as DemoActNumber, false)
      return
    }
    // On Act 06: skip current dwell (advance from Results -> EvidenceDrawer or finish cleanly)
    pausedRef.current = false
    patchState({ paused: false, phase: 'running' })
    skipSignalRef.current = true
    wakeWaiter()
  }, [patchState, runSequenceFrom, wakeWaiter])

  const toggleSpeed = useCallback(() => {
    const nextSpeed: DemoSpeed = speedRef.current === 1 ? 1.6 : 1
    speedRef.current = nextSpeed
    patchState({ speed: nextSpeed })
    wakeWaiter()
  }, [patchState, wakeWaiter])

  // Global keyboard shortcuts: Escape (exit) & Space (pause / resume when not typing)
  useEffect(() => {
    if (state.phase === 'idle') return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        stop()
        return
      }
      if ((event.code === 'Space' || event.key === ' ') && !event.metaKey && !event.ctrlKey && !event.altKey) {
        if (isEditableElement(event.target) || isEditableElement(document.activeElement)) return
        // Respect native Space activation when keyboard focus is explicitly on a non-HUD button
        const activeEl = document.activeElement
        if (activeEl instanceof HTMLButtonElement) return
        if (stateRef.current.phase === 'running' || stateRef.current.phase === 'paused') {
          event.preventDefault()
          togglePause()
        }
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [state.phase, stop, togglePause])

  const active = state.phase !== 'idle'
  const demoRunning = state.phase === 'running' || state.phase === 'paused'
  const progress = state.phase === 'completed'
    ? 1
    : Math.min(1, Math.max(0, (state.act - 1 + state.actFraction) / DEMO_CHAPTERS.length))

  return {
    active,
    demoRunning,
    phase: state.phase,
    act: state.act,
    completedActs: state.completedActs,
    solving: state.solving,
    paused: state.paused,
    speed: state.speed,
    tone: state.tone,
    caption: state.caption,
    telemetry: state.telemetry,
    subStage: state.subStage,
    progress,
    toggle,
    jumpToAct,
    replay,
    togglePause,
    nextAct,
    toggleSpeed,
    stop,
  }
}

export type DemoDirectorBarProps = {
  controller: DemoDirectorController
  hasThreeState?: boolean
}

function blurOnPointerClick(event: MouseEvent<HTMLButtonElement>) {
  // Release button focus on mouse click so Spacebar always controls Pause/Resume seamlessly
  if (event.detail > 0) event.currentTarget.blur()
}

export function DemoDirectorBar({ controller, hasThreeState = false }: DemoDirectorBarProps) {
  const page = useWorkspace((s) => s.page)
  const agentOpen = useWorkspace((s) => s.agentOpen)
  const evidenceOpen = useWorkspace((s) => s.evidenceOpen)
  const [chaptersMenuOpen, setChaptersMenuOpen] = useState(false)
  const menuWrapRef = useRef<HTMLDivElement>(null)

  const isCompleted = controller.phase === 'completed'
  const isResults = page === 'results'
  const compactTopRight = isCompleted && isResults

  useEffect(() => {
    if (!compactTopRight) setChaptersMenuOpen(false)
  }, [compactTopRight])

  useEffect(() => {
    if (!chaptersMenuOpen) return
    const onPointerDown = (event: globalThis.MouseEvent) => {
      if (menuWrapRef.current && !menuWrapRef.current.contains(event.target as Node)) {
        setChaptersMenuOpen(false)
      }
    }
    window.addEventListener('mousedown', onPointerDown)
    return () => window.removeEventListener('mousedown', onPointerDown)
  }, [chaptersMenuOpen])

  if (!controller.active) return null

  const {
    act,
    completedActs,
    solving,
    paused,
    speed,
    tone,
    caption,
    telemetry,
    subStage,
    progress,
    jumpToAct,
    replay,
    togglePause,
    nextAct,
    toggleSpeed,
    stop,
  } = controller

  const classes = [
    'dd-hud',
    `dd-tone-${tone}`,
    isResults ? 'is-results' : 'is-plan',
    hasThreeState && !isResults ? 'has-tristate' : '',
    agentOpen ? 'is-agent-open' : '',
    evidenceOpen ? 'is-evidence-open' : '',
    paused ? 'is-paused' : '',
    isCompleted ? 'is-completed' : '',
  ].filter(Boolean).join(' ')

  if (compactTopRight) {
    return (
      <div
        ref={menuWrapRef}
        className={classes}
        role="status"
        aria-live="polite"
        aria-label="路演导览控制台"
      >
        <div className="dd-compact-row">
          <span className="dd-done-badge">
            <CheckCircle2 size={14} className="dd-lead-icon is-done" aria-hidden="true" />
            <strong>路演完成</strong>
            <span className="dd-sr-only"> · 可点任意章节回看或自由探索</span>
          </span>

          <span className="dd-sep" aria-hidden="true" />

          <button
            type="button"
            className={`dd-ctrl-btn dd-chapters-trigger ${chaptersMenuOpen ? 'is-open' : ''}`}
            aria-expanded={chaptersMenuOpen}
            aria-haspopup="menu"
            onClick={(e) => {
              blurOnPointerClick(e)
              setChaptersMenuOpen((v) => !v)
            }}
          >
            <span>回看章节</span>
            <ChevronDown size={11} className="dd-chev" aria-hidden="true" />
          </button>

          <button
            type="button"
            className="dd-ctrl-btn is-primary"
            onClick={(e) => {
              blurOnPointerClick(e)
              setChaptersMenuOpen(false)
              replay()
            }}
          >
            <RotateCcw size={11} />
            <span>重播</span>
          </button>

          <button
            type="button"
            className="dd-ctrl-btn dd-exit-btn dd-exit-icon-only"
            aria-label="退出路演导览"
            title="退出路演导览（ESC）"
            onClick={(e) => {
              blurOnPointerClick(e)
              setChaptersMenuOpen(false)
              stop()
            }}
          >
            <X size={12} />
          </button>
        </div>

        {chaptersMenuOpen && (
          <div className="dd-chapters-popover" role="menu" aria-label="选择章节回看">
            <div className="dd-pop-head">
              <span>可点任意章节回看或自由探索</span>
              {telemetry && <em className="dd-pop-telemetry num">{telemetry}</em>}
            </div>
            <div className="dd-pop-grid">
              {DEMO_CHAPTERS.map((ch) => (
                <button
                  key={ch.act}
                  type="button"
                  role="menuitem"
                  className={`dd-pop-item dd-tone-${ch.tone}`}
                  onClick={(e) => {
                    blurOnPointerClick(e)
                    setChaptersMenuOpen(false)
                    jumpToAct(ch.act)
                  }}
                >
                  <span className="dd-pop-code num">{ch.code}</span>
                  <span className="dd-pop-copy">
                    <strong>{ch.title}</strong>
                  </span>
                  <Check size={11} strokeWidth={2.6} className="dd-chap-check" aria-hidden="true" />
                </button>
              ))}
            </div>
          </div>
        )}
      </div>
    )
  }

  return (
    <div
      className={classes}
      role="status"
      aria-live="polite"
      aria-label="路演导览控制台"
    >
      {/* Top Tier: 6 Interactive Chapters + Presenter Transport Controls */}
      <div className="dd-top-row">
        <nav className="dd-chapters" aria-label="路演章节导航">
          {DEMO_CHAPTERS.map((ch) => {
            const isActive = ch.act === act && !isCompleted
            const isDone = isCompleted || completedActs.includes(ch.act) || ch.act < act
            return (
              <button
                key={ch.act}
                type="button"
                className={`dd-chap dd-tone-${ch.tone} ${isActive ? 'is-active' : ''} ${isDone && !isActive ? 'is-done' : ''}`}
                aria-current={isActive ? 'step' : undefined}
                title={`跳转至 ${ch.code} ${ch.title}`}
                onClick={(e) => {
                  blurOnPointerClick(e)
                  jumpToAct(ch.act)
                }}
              >
                {isDone && !isActive ? (
                  <Check size={10} strokeWidth={2.8} className="dd-chap-check" aria-hidden="true" />
                ) : (
                  <span className="dd-chap-num num">{ch.code}</span>
                )}
                <span className="dd-chap-label">{ch.shortLabel}</span>
              </button>
            )
          })}
        </nav>

        <span className="dd-sep" aria-hidden="true" />

        <div className="dd-controls">
          {isCompleted ? (
            <button
              type="button"
              className="dd-ctrl-btn is-primary"
              onClick={(e) => {
                blurOnPointerClick(e)
                replay()
              }}
            >
              <RotateCcw size={11} />
              <span>重播</span>
            </button>
          ) : (
            <>
              <button
                type="button"
                className={`dd-ctrl-btn ${paused ? 'is-paused-btn' : ''}`}
                aria-pressed={paused}
                title={paused ? '继续演进（Space）' : '暂停演进（Space）'}
                onClick={(e) => {
                  blurOnPointerClick(e)
                  togglePause()
                }}
              >
                {paused ? <Play size={11} fill="currentColor" /> : <Pause size={11} />}
                <span>{paused ? '继续' : '暂停'}</span>
              </button>

              <button
                type="button"
                className="dd-ctrl-btn"
                disabled={solving}
                title={solving ? '当前求解计算中，请稍候' : act < 6 ? '跳至下一幕' : '推进当前简报'}
                onClick={(e) => {
                  blurOnPointerClick(e)
                  nextAct()
                }}
              >
                <span>下一幕</span>
                <SkipForward size={11} />
              </button>

              <button
                type="button"
                className={`dd-ctrl-btn dd-speed-btn num ${speed > 1 ? 'is-fast' : ''}`}
                title="切换演示倍速（1× 现场演讲 / 1.6× 紧凑录屏）"
                onClick={(e) => {
                  blurOnPointerClick(e)
                  toggleSpeed()
                }}
              >
                {speed}×
              </button>
            </>
          )}

          <button
            type="button"
            className="dd-ctrl-btn dd-exit-btn"
            aria-label="退出路演导览"
            title="退出路演导览（ESC）"
            onClick={(e) => {
              blurOnPointerClick(e)
              stop()
            }}
          >
            <X size={12} />
            <span className="dd-esc-key num">ESC</span>
          </button>
        </div>
      </div>

      {/* Bottom Tier: Live Status Indicator + Narration + Sub-stage / Telemetry */}
      <div className="dd-narration-row">
        <div className="dd-lead">
          {isCompleted ? (
            <CheckCircle2 size={14} className="dd-lead-icon is-done" aria-hidden="true" />
          ) : solving ? (
            <LoaderCircle size={13} className="dd-lead-icon spin" aria-hidden="true" />
          ) : paused ? (
            <span className="dd-paused-pill">已暂停</span>
          ) : (
            <i className="dd-live-dot" aria-hidden="true" />
          )}
          <p className="dd-caption">{caption}</p>
        </div>

        <div className="dd-meta-right">
          {subStage?.pills && !isCompleted && (
            <div className="dd-substage-pills" aria-label="阶段进度">
              {subStage.pills.map((pill, idx) => {
                const stepNum = idx + 1
                const isCur = stepNum === subStage.index
                const isPast = stepNum < subStage.index
                return (
                  <span
                    key={pill.label}
                    className={`dd-sub-pill dd-tone-${pill.tone} ${isCur ? 'is-cur' : ''} ${isPast ? 'is-past' : ''}`}
                  >
                    {pill.label}
                  </span>
                )
              })}
            </div>
          )}

          {telemetry && (
            <span className="dd-telemetry num">{telemetry}</span>
          )}
        </div>
      </div>

      {/* Ultra-fine luminous bottom progress bar */}
      <div className="dd-progress-track" aria-hidden="true">
        <i className="dd-progress-fill" style={{ width: `${Math.round(progress * 1000) / 10}%` }} />
      </div>
    </div>
  )
}
