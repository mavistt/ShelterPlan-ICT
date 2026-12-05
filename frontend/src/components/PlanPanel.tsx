import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  AlertCircle, ArrowRight, Check, ChevronDown, Crosshair, LoaderCircle, Plus, Search, X,
} from 'lucide-react'
import { api } from '../api/client'
import type { AssignmentRow, RegionMetadata, ShelterRecord, TurnEnvelope } from '../api/types'
import {
  WALK_MIN_OPTIONS, isDisasterCoveredByGreenfield, turnStage, useWorkspace, type PlanTab, type PlanningStage,
} from '../state/workspace'
import { humanizeText } from './AgentCopilot'
import {
  BUDGET_PRESETS, COVERAGE_TARGET_PRESETS, FACILITY_MODE_PRESETS,
  buildAssessPrompt, buildGreenfieldPrompt, buildRecoveryPrompt, buildStressPrompt,
  intFmt, isAssessTurn, isGreenfieldTurn, isRecoveryTurn, isStressTurn, latestTurn, num,
  parsePromptConditions, pct, pickCandidates, pickClusteredHighLoadShelters,
  pickMostLoadedShelter, pickTopLoadedShelters, rankSheltersByLoad,
} from '../utils/plan'

type Props = {
  region: RegionMetadata
  shelters: ShelterRecord[]
  ready: boolean
  sessionError: string | null
  submitting: boolean
  demoRunning?: boolean
  localError: string | null
  resultRows: AssignmentRow[]
  baselineRows?: AssignmentRow[]
  onRun: (prompt: string, options?: { fresh?: boolean; snapshotId?: string }) => Promise<TurnEnvelope | null>
  onFetchResultRows: (resultId: string) => Promise<AssignmentRow[]>
  onResetSession?: () => void
}

const TABS: Array<{ id: PlanTab; label: string }> = [
  { id: 'assess', label: '现状评估' },
  { id: 'damage', label: '受灾模拟' },
  { id: 'recover', label: '恢复规划' },
  { id: 'greenfield', label: '选址新建' },
]

const STAGE_META: Record<PlanningStage, { label: string; tone: string }> = {
  assess: { label: '现状评估', tone: 'assess' },
  damage: { label: '受灾模拟', tone: 'damage' },
  recover: { label: '恢复规划', tone: 'recover' },
  greenfield: { label: '选址新建', tone: 'greenfield' },
}

function turnNotice(turn: TurnEnvelope | null, shelterById: Map<string, ShelterRecord>): string | null {
  if (!turn) return null
  if (turn.status === 'NEEDS_CLARIFICATION') {
    return turn.clarification?.question ?? '还需要补充一些条件才能继续计算。'
  }
  if (turn.status === 'FAILED') {
    const err = turn.error
    const msg = typeof err === 'string' ? err : err?.message
    return humanizeText(msg ?? turn.message ?? '计算未成功，请调整条件后重试。', shelterById)
  }
  return null
}

export function PlanPanel({
  region, shelters, ready, sessionError, submitting, demoRunning = false,
  localError, resultRows, baselineRows, onRun, onFetchResultRows, onResetSession,
}: Props) {
  const sessionId = useWorkspace((s) => s.sessionId)
  const messages = useWorkspace((s) => s.messages)
  const historyStack = useWorkspace((s) => s.historyStack)
  const stressedShelterIds = useWorkspace((s) => s.stressedShelterIds)
  const toggleStressedShelter = useWorkspace((s) => s.toggleStressedShelter)
  const setStressedShelterIds = useWorkspace((s) => s.setStressedShelterIds)
  const setSelectedShelterId = useWorkspace((s) => s.setSelectedShelterId)
  const setRecoveryPlan = useWorkspace((s) => s.setRecoveryPlan)
  const recoveryPlan = useWorkspace((s) => s.recoveryPlan)
  const setPage = useWorkspace((s) => s.setPage)
  const setResultsStage = useWorkspace((s) => s.setResultsStage)
  const pushStageSnapshot = useWorkspace((s) => s.pushStageSnapshot)
  const undoLastStage = useWorkspace((s) => s.undoLastStage)
  const rollbackStage = useWorkspace((s) => s.rollbackStage)
  const flyTo = useWorkspace((s) => s.flyTo)
  const flyToOverview = useWorkspace((s) => s.flyToOverview)
  const is3D = useWorkspace((s) => s.is3D)
  const walkMin = useWorkspace((s) => s.walkMin)
  const setWalkMin = useWorkspace((s) => s.setWalkMin)
  const demandRatio = useWorkspace((s) => s.demandRatio)
  const setDemandRatio = useWorkspace((s) => s.setDemandRatio)
  const budgetId = useWorkspace((s) => s.budgetId)
  const setBudgetId = useWorkspace((s) => s.setBudgetId)
  const targetCoverage = useWorkspace((s) => s.targetCoverage)
  const setTargetCoverage = useWorkspace((s) => s.setTargetCoverage)
  const facilityMode = useWorkspace((s) => s.facilityMode)
  const setFacilityMode = useWorkspace((s) => s.setFacilityMode)
  const greenfieldIncludeDamage = useWorkspace((s) => s.greenfieldIncludeDamage)
  const setGreenfieldIncludeDamage = useWorkspace((s) => s.setGreenfieldIncludeDamage)
  const useGreenfieldBase = useWorkspace((s) => s.useGreenfieldBase)
  const setUseGreenfieldBase = useWorkspace((s) => s.setUseGreenfieldBase)
  const greenfieldBaseManual = useWorkspace((s) => s.greenfieldBaseManual)
  const planTab = useWorkspace((s) => s.planTab)
  const setPlanTab = useWorkspace((s) => s.setPlanTab)
  const candsOpen = useWorkspace((s) => s.candidatesExpanded)
  const setCandidatesExpanded = useWorkspace((s) => s.setCandidatesExpanded)

  const [pendingAction, setPendingAction] = useState<'assess' | 'damage' | 'recover' | 'greenfield' | 'pick' | null>(null)
  const [pickMode, setPickMode] = useState<'single' | 'dual' | 'cluster' | null>(null)
  const [busyLabel, setBusyLabel] = useState<string | null>(null)
  const [pickerOpen, setPickerOpen] = useState(false)
  const [pickerQuery, setPickerQuery] = useState('')
  const tabsRef = useRef<HTMLDivElement>(null)
  const tabBtnRefs = useRef<Record<string, HTMLButtonElement | null>>({})
  const [tabThumb, setTabThumb] = useState<{ left: number; width: number; ready: boolean }>({
    left: 0,
    width: 0,
    ready: false,
  })

  useLayoutEffect(() => {
    const measureThumb = () => {
      const btn = tabBtnRefs.current[planTab]
      if (!btn) return
      const nextLeft = btn.offsetLeft
      const nextWidth = btn.offsetWidth
      setTabThumb((prev) => (
        prev.ready && prev.left === nextLeft && prev.width === nextWidth
          ? prev
          : { left: nextLeft, width: nextWidth, ready: nextWidth > 0 }
      ))
    }
    measureThumb()
    const container = tabsRef.current
    if (!container || typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(measureThumb)
    ro.observe(container)
    return () => ro.disconnect()
  }, [planTab])

  const shelterById = useMemo(() => new Map(shelters.map((s) => [s.shelter_id, s])), [shelters])
  const loadById = useMemo(() => {
    const m = new Map<string, number>()
    const source = baselineRows?.length ? baselineRows : resultRows
    for (const r of source) {
      if (typeof r.load_persons === 'number' && Number.isFinite(r.load_persons) && r.load_persons > 0) {
        m.set(r.shelter_id, r.load_persons)
      }
    }
    return m
  }, [baselineRows, resultRows])

  const assessTurn = latestTurn(messages, isAssessTurn)
  const stressTurn = latestTurn(messages, isStressTurn)
  const recoveryTurn = latestTurn(messages, isRecoveryTurn)
  const greenfieldTurn = latestTurn(messages, isGreenfieldTurn)
  const greenfieldSummary = greenfieldTurn?.greenfield ?? null
  const lastSpatialTurn = latestTurn(messages, (t) => turnStage(t) !== null)
  const activeSpatialStage = turnStage(lastSpatialTurn)
  const lastTurn = latestTurn(messages, () => true)
  const running = submitting || Boolean(busyLabel) || lastTurn?.status === 'RUNNING'

  const activeFacilityPreset = FACILITY_MODE_PRESETS.find((m) => m.id === facilityMode) ?? FACILITY_MODE_PRESETS[0]
  const disasterCoveredByGreenfield = isDisasterCoveredByGreenfield(greenfieldTurn, stressedShelterIds)
  const effectiveUseGreenfieldBase = greenfieldBaseManual
    ? useGreenfieldBase
    : (Boolean(greenfieldTurn?.result_id) && !disasterCoveredByGreenfield)

  const budget = BUDGET_PRESETS.find((b) => b.id === budgetId)?.value ?? BUDGET_PRESETS[2]?.value ?? 12
  const candidates = useMemo(
    () => pickCandidates(shelters, stressedShelterIds, resultRows),
    [resultRows, shelters, stressedShelterIds],
  )

  const candidateGroups = useMemo(() => {
    const groups: Array<{ shelterId: string; name: string; items: typeof candidates }> = []
    const byId = new Map<string, { shelterId: string; name: string; items: typeof candidates }>()
    for (const c of candidates) {
      let g = byId.get(c.shelterId)
      if (!g) {
        g = { shelterId: c.shelterId, name: shelterById.get(c.shelterId)?.name ?? c.shelterId, items: [] }
        byId.set(c.shelterId, g)
        groups.push(g)
      }
      g.items.push(c)
    }
    return groups
  }, [candidates, shelterById])

  const selectedDamagedCap = useMemo(
    () => stressedShelterIds.reduce((sum, id) => sum + (shelterById.get(id)?.capacity ?? 0), 0),
    [shelterById, stressedShelterIds],
  )

  const rankedShelters = useMemo(
    () => rankSheltersByLoad(shelters, baselineRows?.length ? baselineRows : resultRows),
    [baselineRows, resultRows, shelters],
  )
  const activeHazardPreset = useMemo<'single' | 'dual' | 'cluster' | null>(() => {
    if (!stressedShelterIds.length || !rankedShelters.length) return null
    const sameSet = (a: string[], b: string[]) => a.length === b.length && a.every((id) => b.includes(id))
    const rows = baselineRows?.length ? baselineRows : resultRows
    const singleIds = pickTopLoadedShelters(shelters, rows, 1).map((s) => s.shelter_id)
    if (sameSet(stressedShelterIds, singleIds)) return 'single'
    const dualIds = pickTopLoadedShelters(shelters, rows, 2).map((s) => s.shelter_id)
    if (sameSet(stressedShelterIds, dualIds)) return 'dual'
    const clusterIds = (rows.length > 0
      ? pickTopLoadedShelters(shelters, rows, 3)
      : pickClusteredHighLoadShelters(shelters, rows, 3)
    ).map((s) => s.shelter_id)
    if (sameSet(stressedShelterIds, clusterIds)) return 'cluster'
    return null
  }, [baselineRows, rankedShelters.length, resultRows, shelters, stressedShelterIds])
  const filteredShelters = useMemo(() => {
    const q = pickerQuery.trim().toLowerCase()
    if (!q) return rankedShelters
    return rankedShelters.filter((s) =>
      s.name.toLowerCase().includes(q)
      || s.community.toLowerCase().includes(q)
      || s.address.toLowerCase().includes(q),
    )
  }, [pickerQuery, rankedShelters])

  // Assess metrics
  const assessServed = num(assessTurn?.metrics?.served_demand)
  const assessCoverage = num(assessTurn?.metrics?.coverage_ratio)
  const parsedAssess = useMemo(() => parsePromptConditions(assessTurn?.user_text), [assessTurn?.user_text])
  const assessWalk = parsedAssess.walkMin ?? walkMin
  const assessRatio = parsedAssess.demandRatio ?? demandRatio
  const assessParamsDirty = Boolean(
    assessTurn && (assessWalk !== walkMin || Math.round(assessRatio * 100) !== Math.round(demandRatio * 100)),
  )

  // Stress simulation metrics
  const stressServed = num(stressTurn?.metrics?.served_demand)
  const stressCoverage = num(stressTurn?.metrics?.coverage_ratio)
  const parsedStress = useMemo(() => parsePromptConditions(stressTurn?.user_text), [stressTurn?.user_text])
  const stressWalk = parsedStress.walkMin ?? walkMin
  const stressRatio = parsedStress.demandRatio ?? demandRatio
  const stressBaseGfId = stressTurn?.greenfield_base?.result_id
    ?? stressTurn?.user_text?.match(/基于选址新建方案\s+([0-9a-zA-Z_-]+)/)?.[1]
    ?? null
  const baselineForLoss = stressBaseGfId
    ? num(greenfieldSummary?.final_served_demand)
    : (assessServed ?? num(recoveryTurn?.composite?.comparison?.baseline?.served_demand))
  const damageLoss = baselineForLoss !== null && stressServed !== null
    ? Math.max(0, baselineForLoss - stressServed)
    : null

  // Recovery metrics
  const recoveryGain = recoveryTurn?.composite?.comparison
    ? (num(recoveryTurn.composite.comparison.recovered?.optimized_served_demand) ?? 0)
      - (num(recoveryTurn.composite.comparison.damaged?.served_demand) ?? 0)
    : null
  const parsedRecovery = useMemo(() => parsePromptConditions(recoveryTurn?.user_text), [recoveryTurn?.user_text])
  const recWalk = parsedRecovery.walkMin ?? recoveryPlan?.walkMin ?? walkMin
  const recRatio = parsedRecovery.demandRatio ?? recoveryPlan?.demandRatio ?? demandRatio
  const recBudget = num(recoveryTurn?.composite?.comparison?.budget_units)
    ?? num(recoveryTurn?.composite?.comparison?.recovered?.budget_units)
    ?? recoveryPlan?.budget
    ?? budget

  const resultLinkRef = useRef<HTMLButtonElement>(null)
  const greenfieldLinkRef = useRef<HTMLButtonElement>(null)
  const recoveryTurnId = recoveryTurn?.turn_id
  const greenfieldTurnId = greenfieldTurn?.turn_id
  useEffect(() => {
    if (recoveryTurnId && planTab === 'recover') {
      resultLinkRef.current?.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' })
    }
  }, [planTab, recoveryTurnId])
  useEffect(() => {
    if (greenfieldTurnId && planTab === 'greenfield') {
      greenfieldLinkRef.current?.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' })
    }
  }, [planTab, greenfieldTurnId])

  const computeBaselineIfMissing = async (): Promise<{ turn: TurnEnvelope | null; rows: AssignmentRow[] }> => {
    const existing = latestTurn(useWorkspace.getState().messages, isAssessTurn)
    const parsed = parsePromptConditions(existing?.user_text)
    const matchesParams = Boolean(
      existing
      && (parsed.walkMin ?? walkMin) === walkMin
      && Math.round((parsed.demandRatio ?? demandRatio) * 100) === Math.round(demandRatio * 100),
    )
    if (matchesParams && existing) {
      if (resultRows.length > 0) return { turn: existing, rows: resultRows }
      const rows = existing.result_id ? await onFetchResultRows(existing.result_id) : []
      return { turn: existing, rows }
    }
    setBusyLabel('先计算现状基线…')
    const baseTurn = await onRun(buildAssessPrompt(region.town, walkMin, demandRatio))
    if (!baseTurn || baseTurn.status !== 'SUCCEEDED') return { turn: baseTurn, rows: [] }
    const rows = baseTurn.result_id ? await onFetchResultRows(baseTurn.result_id) : []
    return { turn: baseTurn, rows }
  }

  const focusShelter = (target: ShelterRecord) => {
    flyTo(target.lon, target.lat, target.shelter_id, 14.4, is3D ? { pitch: 52, bearing: -22, duration: 900 } : undefined)
  }

  const focusShelters = (targets: ShelterRecord[]) => {
    if (!targets.length) return
    if (targets.length === 1) {
      focusShelter(targets[0])
      return
    }
    const avgLon = targets.reduce((sum, s) => sum + s.lon, 0) / targets.length
    const avgLat = targets.reduce((sum, s) => sum + s.lat, 0) / targets.length
    const minLon = Math.min(...targets.map((s) => s.lon))
    const maxLon = Math.max(...targets.map((s) => s.lon))
    const minLat = Math.min(...targets.map((s) => s.lat))
    const maxLat = Math.max(...targets.map((s) => s.lat))
    const span = Math.max(maxLon - minLon, maxLat - minLat)
    const zoom = span < 0.014 ? 14.15 : span < 0.028 ? 13.7 : 13.2
    setSelectedShelterId(null)
    flyTo(avgLon, avgLat, undefined, zoom, is3D ? { pitch: 52, bearing: -18, duration: 950 } : undefined)
  }

  const pickPreset = async (mode: 'single' | 'dual' | 'cluster') => {
    if (!shelters.length || demoRunning || running) return
    const selectFrom = (rows: AssignmentRow[]) => {
      if (mode === 'single') return pickTopLoadedShelters(shelters, rows, 1)
      if (mode === 'dual') return pickTopLoadedShelters(shelters, rows, 2)
      return rows.length > 0
        ? pickTopLoadedShelters(shelters, rows, 3)
        : pickClusteredHighLoadShelters(shelters, rows, 3)
    }
    if (resultRows.length > 0 || !ready) {
      const targets = selectFrom(resultRows)
      if (!targets.length) return
      setStressedShelterIds(targets.map((s) => s.shelter_id))
      focusShelters(targets)
      return
    }
    setPendingAction('pick')
    setPickMode(mode)
    setBusyLabel('正在识别高负载场所…')
    try {
      const { rows } = await computeBaselineIfMissing()
      const targets = selectFrom(rows)
      if (!targets.length) return
      setStressedShelterIds(targets.map((s) => s.shelter_id))
      focusShelters(targets)
    } finally {
      setBusyLabel(null)
      setPickMode(null)
    }
  }

  const runAssess = async () => {
    if (disabled) return
    setPendingAction('assess')
    setBusyLabel('正在评估覆盖现状…')
    const prevStage = activeSpatialStage
    const snapId = pushStageSnapshot(prevStage ? STAGE_META[prevStage].label : '初始沙盘', prevStage)
    setStressedShelterIds([])
    setSelectedShelterId(null)
    try {
      await onRun(buildAssessPrompt(region.town, walkMin, demandRatio), { snapshotId: snapId })
    } finally {
      setBusyLabel(null)
    }
  }

  const runStress = async () => {
    if (disabled || !shelters.length) return
    setPendingAction('damage')
    try {
      const ws = useWorkspace.getState()
      const useBase = ws.greenfieldBaseManual
        ? ws.useGreenfieldBase
        : (Boolean(greenfieldTurn?.result_id) && !isDisasterCoveredByGreenfield(greenfieldTurn, ws.stressedShelterIds))
      const baseGfId = greenfieldTurn?.result_id && useBase ? greenfieldTurn.result_id : null
      let rows = resultRows
      if (baseGfId) {
        if (!rows.length) {
          rows = await onFetchResultRows(baseGfId)
        }
      } else {
        const base = await computeBaselineIfMissing()
        if (base.turn && base.turn.status !== 'SUCCEEDED') return
        rows = base.rows
      }

      let damagedIds = useWorkspace.getState().stressedShelterIds
      if (!damagedIds.length) {
        const target = pickMostLoadedShelter(shelters, rows.length ? rows : resultRows)
        if (!target) return
        damagedIds = [target.shelter_id]
        setStressedShelterIds(damagedIds)
        focusShelter(target)
      }

      const finalWs = useWorkspace.getState()
      const finalUseBase = finalWs.greenfieldBaseManual
        ? finalWs.useGreenfieldBase
        : (Boolean(greenfieldTurn?.result_id) && !isDisasterCoveredByGreenfield(greenfieldTurn, damagedIds))
      const finalBaseGfId = greenfieldTurn?.result_id && finalUseBase ? greenfieldTurn.result_id : null

      setBusyLabel('正在模拟受灾影响…')
      const rawStressPrompt = buildStressPrompt(region.town, damagedIds, walkMin, demandRatio, finalBaseGfId)
      const stressPrompt = greenfieldTurn?.result_id && !finalUseBase
        ? rawStressPrompt.replace(/步行时间为(\d+(?:\.\d+)?)分钟。/, '步行时间为$1分钟，仅现状已建，不含新建。')
        : rawStressPrompt
      await onRun(stressPrompt)
    } finally {
      setBusyLabel(null)
    }
  }

  const runRecovery = async () => {
    if (disabled || !shelters.length) return
    setPendingAction('recover')
    try {
      const ws = useWorkspace.getState()
      const useBase = ws.greenfieldBaseManual
        ? ws.useGreenfieldBase
        : (Boolean(greenfieldTurn?.result_id) && !isDisasterCoveredByGreenfield(greenfieldTurn, ws.stressedShelterIds))
      const baseGfId = greenfieldTurn?.result_id && useBase ? greenfieldTurn.result_id : null
      let activeRows = resultRows

      const stressMatches = Boolean(
        stressTurn?.result_id
        && stressWalk === walkMin
        && Math.round(stressRatio * 100) === Math.round(demandRatio * 100)
        && (stressBaseGfId ?? null) === (baseGfId ?? null),
      )
      if (stressMatches && stressTurn?.result_id) {
        const postDisasterRows = await onFetchResultRows(stressTurn.result_id)
        if (postDisasterRows.length > 0) activeRows = postDisasterRows
      } else if (!activeRows.length) {
        if (baseGfId) {
          activeRows = await onFetchResultRows(baseGfId)
        } else {
          const { turn: baseTurn, rows } = await computeBaselineIfMissing()
          if (baseTurn && baseTurn.status !== 'SUCCEEDED') return
          activeRows = rows
        }
      }

      let damagedIds = useWorkspace.getState().stressedShelterIds
      if (!damagedIds.length) {
        const target = pickMostLoadedShelter(shelters, activeRows)
        if (!target) return
        damagedIds = [target.shelter_id]
        setStressedShelterIds(damagedIds)
        focusShelter(target)
      }

      const finalWs = useWorkspace.getState()
      const finalUseBase = finalWs.greenfieldBaseManual
        ? finalWs.useGreenfieldBase
        : (Boolean(greenfieldTurn?.result_id) && !isDisasterCoveredByGreenfield(greenfieldTurn, damagedIds))
      const finalBaseGfId = greenfieldTurn?.result_id && finalUseBase ? greenfieldTurn.result_id : null

      const nextCandidates = pickCandidates(shelters, damagedIds, activeRows)
      if (!nextCandidates.length) return
      setRecoveryPlan({
        budget,
        damagedIds: [...damagedIds],
        candidates: nextCandidates,
        walkMin,
        demandRatio,
      })
      setBusyLabel('正在生成恢复方案…')
      const rawRecoveryPrompt = buildRecoveryPrompt(region.town, damagedIds, budget, nextCandidates, walkMin, demandRatio, finalBaseGfId)
      const recoveryPrompt = greenfieldTurn?.result_id && !finalUseBase
        ? rawRecoveryPrompt.replace(/步行时间为(\d+(?:\.\d+)?)分钟。/, '步行时间为$1分钟，仅现状已建，不含新建。')
        : rawRecoveryPrompt
      await onRun(recoveryPrompt)
    } finally {
      setBusyLabel(null)
    }
  }

  const runGreenfield = async () => {
    if (disabled) return
    setPendingAction('greenfield')
    setBusyLabel('正在优化选址方案…')
    const ws = useWorkspace.getState()
    const effectiveDisabled = ws.stressedShelterIds.length > 0 && ws.greenfieldIncludeDamage
      ? [...ws.stressedShelterIds]
      : []
    let snapId: string | undefined
    if (ws.stressedShelterIds.length > 0 && !ws.greenfieldIncludeDamage) {
      const prevStage = activeSpatialStage
      snapId = pushStageSnapshot(prevStage ? STAGE_META[prevStage].label : '初始沙盘', prevStage)
      setStressedShelterIds([])
      setSelectedShelterId(null)
    }
    flyToOverview(is3D ? { pitch: 50, bearing: -18, duration: 900 } : { duration: 750 })
    try {
      await onRun(
        buildGreenfieldPrompt(region.town, targetCoverage, facilityMode, walkMin, demandRatio, effectiveDisabled),
        snapId ? { snapshotId: snapId } : undefined,
      )
    } finally {
      setBusyLabel(null)
    }
  }

  const openStageResults = (stage: PlanningStage) => {
    setResultsStage(stage)
    setPage('results')
  }

  const handleUndo = () => {
    if (running || demoRunning) return
    const res = undoLastStage()
    if (res && sessionId) {
      void api.rollbackSession(sessionId, res.survivingTurnIds)
    }
  }

  const handleWithdraw = (stage: PlanningStage) => {
    if (running || demoRunning) return
    const res = rollbackStage(stage)
    if (res.removedCount > 0 && sessionId) {
      void api.rollbackSession(sessionId, res.survivingTurnIds)
    }
  }

  const disabled = !ready || running || demoRunning
  const notice = pendingAction !== null ? turnNotice(lastTurn, shelterById) : null
  const ratioPct = Math.round(demandRatio * 100)
  const sliderFillPct = ((ratioPct - 10) / 30) * 100

  const renderConditionControls = () => (
    <>
      <div className="dx-field">
        <div className="dx-field-head">
          <span>步行时间</span>
          <b className="num">{walkMin} 分钟</b>
        </div>
        <div className="dx-walk-seg" role="radiogroup" aria-label="步行时间">
          {WALK_MIN_OPTIONS.map((m) => (
            <button
              key={m}
              type="button"
              role="radio"
              aria-checked={walkMin === m}
              className={walkMin === m ? 'active' : ''}
              disabled={demoRunning}
              onClick={() => setWalkMin(m)}
            >
              <span className="num">{m}</span> 分钟
            </button>
          ))}
        </div>
      </div>

      <div className="dx-field">
        <div className="dx-field-head">
          <span>需求比例</span>
          <b className="num">{ratioPct}%</b>
        </div>
        <input
          type="range"
          className="dx-range"
          style={{ '--dx-fill': `${sliderFillPct}%` } as React.CSSProperties}
          min={10}
          max={40}
          step={5}
          value={ratioPct}
          aria-label="需求比例"
          disabled={demoRunning}
          onChange={(e) => setDemandRatio(Number(e.target.value) / 100)}
        />
        <div className="dx-range-ticks num" aria-hidden="true">
          <span>10%</span>
          <span>20%</span>
          <span>30%</span>
          <span>40%</span>
        </div>
      </div>
    </>
  )

  const renderDamagePicker = () => (
    <div className="dx-field">
      <div className="dx-field-head">
        <div className="dx-field-title-group">
          <span>受灾停用场所</span>
          {stressedShelterIds.length > 0 && (
            <span className="dx-damage-summary num">
              已选 {stressedShelterIds.length} 处 · {intFmt.format(selectedDamagedCap)} 人
            </span>
          )}
        </div>
        {stressedShelterIds.length > 0 && (
          <button
            type="button"
            className="dx-clear-btn"
            disabled={demoRunning || running}
            onClick={() => setStressedShelterIds([])}
          >
            清空
          </button>
        )}
      </div>

      <div className="dx-hazard-chips" role="group" aria-label="快捷灾情组合">
        <button
          type="button"
          className={`dx-hazard-chip ${activeHazardPreset === 'single' ? 'is-active' : ''}`}
          aria-pressed={activeHazardPreset === 'single'}
          disabled={!shelters.length || demoRunning || running}
          onClick={() => void pickPreset('single')}
        >
          {pendingAction === 'pick' && pickMode === 'single' && running
            ? <LoaderCircle size={11} className="spin" />
            : <Crosshair size={11} />}
          <span>选负载最高 1处</span>
        </button>
        <button
          type="button"
          className={`dx-hazard-chip ${activeHazardPreset === 'dual' ? 'is-active' : ''}`}
          aria-pressed={activeHazardPreset === 'dual'}
          disabled={shelters.length < 2 || demoRunning || running}
          onClick={() => void pickPreset('dual')}
        >
          {pendingAction === 'pick' && pickMode === 'dual' && running && <LoaderCircle size={11} className="spin" />}
          <span>双核并发 2处</span>
        </button>
        <button
          type="button"
          className={`dx-hazard-chip ${activeHazardPreset === 'cluster' ? 'is-active' : ''}`}
          aria-pressed={activeHazardPreset === 'cluster'}
          disabled={shelters.length < 3 || demoRunning || running}
          onClick={() => void pickPreset('cluster')}
        >
          {pendingAction === 'pick' && pickMode === 'cluster' && running && <LoaderCircle size={11} className="spin" />}
          <span>片区连片 3处</span>
        </button>
      </div>

      {stressedShelterIds.length > 0 ? (
        <ul className={`dx-damage-list ${stressedShelterIds.length >= 4 ? 'is-compact' : ''}`}>
          {stressedShelterIds.map((id) => {
            const s = shelterById.get(id)
            const baseLoad = loadById.get(id)
            return (
              <li key={id}>
                <button
                  type="button"
                  className="dx-damage-copy"
                  onClick={() => { if (s) focusShelter(s) }}
                  title={s ? `${s.name} · 容量 ${intFmt.format(s.capacity)} 人` : id}
                >
                  <span className="dx-damage-name">{s?.name ?? id}</span>
                  {s && (
                    <small className="dx-damage-meta num">
                      {baseLoad !== undefined && baseLoad > 0
                        ? `负载 ${intFmt.format(Math.round(baseLoad))}`
                        : `容量 ${intFmt.format(s.capacity)}`}
                    </small>
                  )}
                </button>
                <button
                  type="button"
                  className="dx-damage-remove"
                  aria-label={`移除 ${s?.name ?? id}`}
                  disabled={demoRunning || running}
                  onClick={() => toggleStressedShelter(id)}
                >
                  <X size={12} />
                </button>
              </li>
            )
          })}
        </ul>
      ) : (
        <p className="dx-picker-empty">
          在地图点选（或 Shift+点击多选）场所，或点选上方快捷组合。
        </p>
      )}

      <div className={`dx-multi-picker ${pickerOpen ? 'is-open' : ''}`}>
        <button
          type="button"
          className="dx-multi-trigger"
          aria-expanded={pickerOpen}
          disabled={!shelters.length || demoRunning || running}
          onClick={() => setPickerOpen((v) => !v)}
        >
          <span className="dx-multi-trigger-label">
            <Plus size={12} /> 多选添加场所
          </span>
          <span className="dx-collapse-meta num">
            共 {shelters.length} 处
            <ChevronDown size={13} className="dx-collapse-chev" />
          </span>
        </button>

        {pickerOpen && (
          <div className="dx-multi-body">
            <div className="dx-multi-search">
              <Search size={12} aria-hidden="true" />
              <input
                type="text"
                value={pickerQuery}
                onChange={(e) => setPickerQuery(e.target.value)}
                placeholder="按场所名称或社区筛选…"
                aria-label="筛选避难场所"
              />
              {pickerQuery && (
                <button
                  type="button"
                  className="dx-multi-search-clear"
                  aria-label="清空筛选"
                  onClick={() => setPickerQuery('')}
                >
                  <X size={11} />
                </button>
              )}
            </div>

            <div className="dx-multi-list" role="group" aria-label="避难场所多选清单">
              {filteredShelters.length > 0 ? filteredShelters.map((s) => {
                const checked = stressedShelterIds.includes(s.shelter_id)
                const liveLoad = loadById.get(s.shelter_id)
                return (
                  <button
                    key={s.shelter_id}
                    type="button"
                    role="checkbox"
                    aria-checked={checked}
                    className={`dx-multi-item ${checked ? 'is-checked' : ''}`}
                    onClick={() => toggleStressedShelter(s.shelter_id)}
                  >
                    <span className="dx-multi-check" aria-hidden="true">
                      {checked && <Check size={10} strokeWidth={3} />}
                    </span>
                    <span className="dx-multi-info">
                      <strong>{s.name}</strong>
                      <small className="num">
                        {s.community ? `${s.community} · ` : ''}容量 {intFmt.format(s.capacity)} 人
                        {liveLoad !== undefined ? ` · 负载 ${intFmt.format(Math.round(liveLoad))}` : ''}
                      </small>
                    </span>
                  </button>
                )
              }) : (
                <p className="dx-multi-empty">未找到匹配的避难场所</p>
              )}
            </div>

            <div className="dx-multi-foot">
              <span className="num">
                已选 {stressedShelterIds.length} 处 · {intFmt.format(selectedDamagedCap)} 人
              </span>
              <button
                type="button"
                className="dx-multi-done"
                onClick={() => setPickerOpen(false)}
              >
                完成
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  )

  const renderGreenfieldBaseToggle = () => (
    greenfieldTurn?.result_id ? (
      <div className="dx-base-ctx-wrap">
        <div className="dx-base-context-pill is-gf-ctx" role="group" aria-label="规划基底切换">
          <span className="dx-base-ctx-label">
            <i className="dx-base-ctx-dot is-gf" aria-hidden="true" />
            规划基底
          </span>
          <div className="dx-base-ctx-seg" role="radiogroup" aria-label="规划基底">
            <button
              type="button"
              role="radio"
              aria-checked={effectiveUseGreenfieldBase}
              className={effectiveUseGreenfieldBase ? 'active is-gf' : ''}
              disabled={demoRunning || running}
              onClick={() => setUseGreenfieldBase(true)}
            >
              含选址新建{greenfieldSummary?.total_new_sites ? `(+${greenfieldSummary.total_new_sites}处)` : ''}
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={!effectiveUseGreenfieldBase}
              className={!effectiveUseGreenfieldBase ? 'active' : ''}
              disabled={demoRunning || running}
              onClick={() => setUseGreenfieldBase(false)}
            >
              仅现状已建
            </button>
          </div>
        </div>
        {effectiveUseGreenfieldBase && disasterCoveredByGreenfield && (
          <p className="dx-base-covered-hint">
            当前选址已兜底所选停用点；测抗灾请增选停用点或切「仅现状」
          </p>
        )}
      </div>
    ) : null
  )

  return (
    <aside className="dx-panel" aria-label="规划工作台">
      <div className="dx-fn-tabs-wrap">
        <div
          ref={tabsRef}
          className={`dx-fn-tabs ${tabThumb.ready ? 'has-thumb' : ''}`}
          role="tablist"
          aria-label="规划功能"
        >
          <span
            className="dx-fn-thumb"
            aria-hidden="true"
            style={{
              transform: `translate3d(${tabThumb.left}px, 0, 0)`,
              width: `${tabThumb.width}px`,
              opacity: tabThumb.ready ? 1 : 0,
            }}
          />
          {TABS.map((t) => {
            const active = planTab === t.id
            const hasDone = (t.id === 'assess' && Boolean(assessTurn))
              || (t.id === 'damage' && Boolean(stressTurn))
              || (t.id === 'recover' && Boolean(recoveryTurn))
              || (t.id === 'greenfield' && Boolean(greenfieldTurn))
            return (
              <button
                key={t.id}
                ref={(el) => { tabBtnRefs.current[t.id] = el }}
                type="button"
                role="tab"
                aria-selected={active}
                className={`dx-fn-tab ${active ? 'active' : ''}`}
                disabled={demoRunning}
                onClick={() => setPlanTab(t.id)}
              >
                <span>{t.label}</span>
                {hasDone && <i className={`dx-fn-dot tone-${t.id}`} aria-hidden="true" />}
              </button>
            )
          })}
        </div>
      </div>

      {(lastSpatialTurn || historyStack.length > 0) && (
        <div className="dx-stage-bar" role="region" aria-label="规划阶段与回退">
          <span className="dx-stage-current">
            <i
              className={`dx-stage-dot ${activeSpatialStage ? `tone-${STAGE_META[activeSpatialStage].tone}` : 'tone-idle'}`}
              aria-hidden="true"
            />
            当前生效：<b>{activeSpatialStage ? STAGE_META[activeSpatialStage].label : '初始沙盘'}</b>
          </span>
          <div className="dx-stage-actions">
            <button
              type="button"
              className="dx-stage-btn"
              disabled={historyStack.length === 0 || running || demoRunning}
              title="回退上一步"
              onClick={handleUndo}
            >
              ↶ 回退
            </button>
            {onResetSession && (
              <button
                type="button"
                className="dx-stage-btn is-reset"
                disabled={running || demoRunning}
                title="重置全部规划"
                onClick={onResetSession}
              >
                重置
              </button>
            )}
          </div>
        </div>
      )}

      {sessionError && (
        <div className="dx-alert">
          <AlertCircle size={14} />
          <span>{sessionError}</span>
        </div>
      )}

      <div className="dx-fn-body" role="tabpanel">
        {planTab === 'assess' && (
          <div key="assess" className="dx-tab-pane">
            {renderConditionControls()}

            <button
              type="button"
              className={`dx-btn primary tone-assess ${running && pendingAction === 'assess' ? 'is-busy' : ''} ${demoRunning ? 'is-demo-active' : ''}`}
              disabled={disabled}
              onClick={() => void runAssess()}
            >
              {running && pendingAction === 'assess'
                ? <><LoaderCircle size={15} className="spin" /> {busyLabel ?? '计算中…'}</>
                : demoRunning
                  ? (submitting ? <><LoaderCircle size={15} className="spin" /> 演示评估中…</> : '自动演示中')
                  : assessTurn ? '重新评估' : '开始评估'}
            </button>

            {assessTurn && assessServed !== null && (
              <div className="dx-kpi-line is-assess">
                <div className="dx-kpi-top">
                  <div className="dx-kpi-copy">
                    <span className="dx-kpi-eyebrow is-assess">现状覆盖率</span>
                    <b className="num">{pct(assessCoverage)}</b>
                  </div>
                  <div className="dx-kpi-actions">
                    <button
                      type="button"
                      className="dx-kpi-withdraw"
                      disabled={running || demoRunning}
                      title="撤回现状评估结果"
                      onClick={() => handleWithdraw('assess')}
                    >
                      撤回
                    </button>
                    <button
                      type="button"
                      className="dx-kpi-cta is-assess"
                      onClick={() => openStageResults('assess')}
                    >
                      查看效果 <ArrowRight size={13} />
                    </button>
                  </div>
                </div>
                <span className="dx-kpi-sub">
                  已服务 <em className="num">{intFmt.format(assessServed)}</em> 人 · {assessWalk}分/{Math.round(assessRatio * 100)}%
                  {assessParamsDirty ? '（条件已调）' : ''}
                </span>
              </div>
            )}
          </div>
        )}

        {planTab === 'damage' && (
          <div key="damage" className="dx-tab-pane">
            {renderGreenfieldBaseToggle()}
            {renderDamagePicker()}

            <button
              type="button"
              className={`dx-btn primary tone-damage ${running && pendingAction === 'damage' ? 'is-busy' : ''} ${demoRunning ? 'is-demo-active' : ''}`}
              disabled={disabled || !shelters.length}
              onClick={() => void runStress()}
            >
              {running && pendingAction === 'damage'
                ? <><LoaderCircle size={15} className="spin" /> {busyLabel ?? '模拟中…'}</>
                : demoRunning
                  ? (submitting ? <><LoaderCircle size={15} className="spin" /> 演示推演中…</> : '自动演示中')
                  : '开始受灾模拟'}
            </button>

            {stressTurn && stressServed !== null && (
              <div className="dx-kpi-line is-damage">
                <div className="dx-kpi-top">
                  <div className="dx-kpi-copy">
                    <span className="dx-kpi-eyebrow is-damage">受灾影响</span>
                    <b className="num">
                      {damageLoss !== null ? `−${intFmt.format(damageLoss)} 人` : `${intFmt.format(stressServed)} 人`}
                    </b>
                  </div>
                  <div className="dx-kpi-actions">
                    <button
                      type="button"
                      className="dx-kpi-withdraw is-damage"
                      disabled={running || demoRunning}
                      title="撤回受灾模拟结果"
                      onClick={() => handleWithdraw('damage')}
                    >
                      撤回
                    </button>
                    <button
                      type="button"
                      className="dx-kpi-cta is-damage"
                      onClick={() => openStageResults('damage')}
                    >
                      查看效果 <ArrowRight size={13} />
                    </button>
                  </div>
                </div>
                <span className="dx-kpi-sub">
                  受灾后服务 <em className="num">{intFmt.format(stressServed)}</em> 人（{pct(stressCoverage)}）· {stressWalk}分/{Math.round(stressRatio * 100)}%
                </span>
              </div>
            )}
          </div>
        )}

        {planTab === 'recover' && (
          <div key="recover" className="dx-tab-pane">
            {renderGreenfieldBaseToggle()}
            {renderDamagePicker()}

            <div className="dx-field">
              <div className="dx-field-head">
                <span>恢复预算</span>
                <b className="num">{budget} 单位</b>
              </div>
              <div
                className="dx-segment"
                role="radiogroup"
                aria-label="恢复预算"
                style={{ gridTemplateColumns: `repeat(${BUDGET_PRESETS.length}, 1fr)` }}
              >
                {BUDGET_PRESETS.map((b) => (
                  <button
                    key={b.id}
                    type="button"
                    role="radio"
                    aria-checked={budgetId === b.id}
                    className={budgetId === b.id ? 'active' : ''}
                    disabled={demoRunning}
                    onClick={() => setBudgetId(b.id)}
                  >
                    <span>{b.label}</span>
                    <small className="num">{b.value} 单位</small>
                  </button>
                ))}
              </div>
            </div>

            <div className={`dx-collapse ${candsOpen ? 'is-open' : ''}`}>
              <button
                type="button"
                className="dx-collapse-toggle"
                aria-expanded={candsOpen}
                onClick={() => setCandidatesExpanded(!candsOpen)}
              >
                <span>查看候选扩容方案</span>
                <span className="dx-collapse-meta num">
                  {candidates.length
                    ? `${candidates.length} 项方案 · ${candidateGroups.length} 处`
                    : '自动匹配'}
                  <ChevronDown size={13} className="dx-collapse-chev" />
                </span>
              </button>
              {candsOpen && (
                <div className="dx-collapse-body">
                  {candidateGroups.length > 0 ? (
                    <>
                      {candidateGroups.some((g) => g.items.length > 1) && (
                        <div className="dx-cand-subhead">
                          <span>同址 Ⅰ档 / Ⅱ档 二选一互斥</span>
                          <span>点击场所定位</span>
                        </div>
                      )}
                      {candidateGroups.map((group) => {
                        const shelter = shelterById.get(group.shelterId)
                        return (
                          <div key={group.shelterId} className="dx-cand-group">
                            <div className="dx-cand-group-head">
                              <button
                                type="button"
                                className="dx-cand-site"
                                onClick={() => { if (shelter) focusShelter(shelter) }}
                                title="在地图定位该候选场所"
                              >
                                {group.name}
                              </button>
                            </div>
                            <div className="dx-cand-tiers">
                              {group.items.map((c, idx) => (
                                <div key={c.optionId ?? `${c.shelterId}-${idx}`} className="dx-cand-tier-chip num">
                                  {c.tierLabel && (
                                    <i className={`dx-tier-badge tier-${c.tier ?? 1}`}>{c.tierLabel}</i>
                                  )}
                                  <span>+{intFmt.format(c.capacity)} 人</span>
                                  <em>成本 {c.cost}</em>
                                </div>
                              ))}
                            </div>
                          </div>
                        )
                      })}
                    </>
                  ) : (
                    <p className="dx-hint">选定受灾场所后，自动按周边片区匹配多档位可扩容方案。</p>
                  )}
                </div>
              )}
            </div>

            <button
              type="button"
              className={`dx-btn primary tone-recover ${running && pendingAction === 'recover' ? 'is-busy' : ''} ${demoRunning ? 'is-demo-active' : ''}`}
              disabled={disabled || !shelters.length}
              onClick={() => void runRecovery()}
            >
              {running && pendingAction === 'recover'
                ? <><LoaderCircle size={15} className="spin" /> {busyLabel ?? '正在生成方案…'}</>
                : demoRunning
                  ? (submitting ? <><LoaderCircle size={15} className="spin" /> 演示优化中…</> : '自动演示中')
                  : '生成恢复方案'}
            </button>

            {recoveryTurn && recoveryGain !== null && (
              <div className="dx-kpi-line is-recovery">
                <div className="dx-kpi-top">
                  <div className="dx-kpi-copy">
                    <span className="dx-kpi-eyebrow is-recovery">恢复净增</span>
                    <b className="num">+{intFmt.format(recoveryGain)} 人</b>
                  </div>
                  <div className="dx-kpi-actions">
                    <button
                      type="button"
                      className="dx-kpi-withdraw is-recovery"
                      disabled={running || demoRunning}
                      title="撤回恢复规划结果"
                      onClick={() => handleWithdraw('recover')}
                    >
                      撤回
                    </button>
                    <button
                      ref={resultLinkRef}
                      type="button"
                      className="dx-kpi-cta"
                      onClick={() => openStageResults('recover')}
                    >
                      查看效果 <ArrowRight size={13} />
                    </button>
                  </div>
                </div>
                <span className="dx-kpi-sub">
                  预算 {recBudget} 单位 · {recWalk}分/{Math.round(recRatio * 100)}%
                </span>
              </div>
            )}
          </div>
        )}

        {planTab === 'greenfield' && (
          <div key="greenfield" className="dx-tab-pane is-greenfield-pane">
            {stressedShelterIds.length > 0 && (
              <div className="dx-base-context-pill is-damage-ctx" role="group" aria-label="选址受灾基底切换">
                <span className="dx-base-ctx-label">
                  <i className="dx-base-ctx-dot is-damage" aria-hidden="true" />
                  受灾状态：停用 <b className="num">{stressedShelterIds.length}</b> 处
                </span>
                <div className="dx-base-ctx-seg" role="radiogroup" aria-label="选址受灾基底">
                  <button
                    type="button"
                    role="radio"
                    aria-checked={greenfieldIncludeDamage}
                    className={greenfieldIncludeDamage ? 'active is-damage' : ''}
                    disabled={demoRunning || running}
                    onClick={() => setGreenfieldIncludeDamage(true)}
                  >
                    计入停用
                  </button>
                  <button
                    type="button"
                    role="radio"
                    aria-checked={!greenfieldIncludeDamage}
                    className={!greenfieldIncludeDamage ? 'active' : ''}
                    disabled={demoRunning || running}
                    onClick={() => setGreenfieldIncludeDamage(false)}
                  >
                    无灾全开
                  </button>
                </div>
              </div>
            )}

            <div className="dx-field">
              <div className="dx-field-head">
                <span>目标覆盖率</span>
                <b className="num">{Math.round(targetCoverage * 100)}%</b>
              </div>
              <div
                className="dx-segment"
                role="radiogroup"
                aria-label="目标覆盖率"
                style={{ gridTemplateColumns: `repeat(${COVERAGE_TARGET_PRESETS.length}, minmax(0, 1fr))` }}
              >
                {COVERAGE_TARGET_PRESETS.map((p) => {
                  const selected = Math.round(targetCoverage * 100) === Math.round(p.value * 100)
                  return (
                    <button
                      key={p.value}
                      type="button"
                      role="radio"
                      aria-checked={selected}
                      className={selected ? 'active' : ''}
                      disabled={demoRunning}
                      onClick={() => setTargetCoverage(p.value)}
                    >
                      <span className="num">{p.label}</span>
                      <small>{p.sub}</small>
                    </button>
                  )
                })}
              </div>
            </div>

            <div className="dx-field">
              <div className="dx-field-head">
                <span>设施建制</span>
                <b>{activeFacilityPreset.label}</b>
              </div>
              <div
                className="dx-segment"
                role="radiogroup"
                aria-label="设施建制"
                style={{ gridTemplateColumns: `repeat(${FACILITY_MODE_PRESETS.length}, minmax(0, 1fr))` }}
              >
                {FACILITY_MODE_PRESETS.map((m) => (
                  <button
                    key={m.id}
                    type="button"
                    role="radio"
                    aria-checked={facilityMode === m.id}
                    className={facilityMode === m.id ? 'active' : ''}
                    disabled={demoRunning}
                    onClick={() => setFacilityMode(m.id)}
                  >
                    <span>{m.label}</span>
                    <small>{m.sub}</small>
                  </button>
                ))}
              </div>
              <p className="dx-spec-note num">
                <span className="dx-spec-item">
                  <i className="dx-spec-diamond is-vtemp" aria-hidden="true" />
                  临时 1,800人·成本2
                </span>
                <span className="dx-spec-sep" aria-hidden="true">｜</span>
                <span className="dx-spec-item">
                  <i className="dx-spec-diamond is-vperm" aria-hidden="true" />
                  永久 5,000人·成本5
                </span>
              </p>
            </div>

            {renderConditionControls()}

            <button
              type="button"
              className={`dx-btn primary tone-greenfield ${running && pendingAction === 'greenfield' ? 'is-busy' : ''} ${demoRunning ? 'is-demo-active' : ''}`}
              disabled={disabled}
              onClick={() => void runGreenfield()}
            >
              {running && pendingAction === 'greenfield'
                ? <><LoaderCircle size={15} className="spin" /> {busyLabel ?? '正在优化选址方案…'}</>
                : demoRunning
                  ? (submitting ? <><LoaderCircle size={15} className="spin" /> 演示选址中…</> : '自动演示中')
                  : '一键规划新建选址'}
            </button>

            {greenfieldSummary && (
              <div className="dx-kpi-line is-greenfield">
                <div className="dx-kpi-top">
                  <div className="dx-kpi-copy">
                    <span className="dx-kpi-eyebrow">覆盖率跃升</span>
                    <b className="num">
                      {pct(greenfieldSummary.baseline_coverage_ratio)} → {pct(greenfieldSummary.final_coverage_ratio)}
                    </b>
                  </div>
                  <div className="dx-kpi-actions">
                    <button
                      type="button"
                      className="dx-kpi-withdraw"
                      disabled={running || demoRunning}
                      title="撤回选址新建结果"
                      onClick={() => handleWithdraw('greenfield')}
                    >
                      撤回
                    </button>
                    <button
                      ref={greenfieldLinkRef}
                      type="button"
                      className="dx-kpi-cta is-greenfield"
                      onClick={() => openStageResults('greenfield')}
                    >
                      查看效果 <ArrowRight size={13} />
                    </button>
                  </div>
                </div>
                <span className="dx-kpi-sub">
                  拟建 <em className="num">{greenfieldSummary.total_new_sites}</em> 处（<em className="num is-vperm">永久 {greenfieldSummary.permanent_count}</em> · <em className="num is-vtemp">临时 {greenfieldSummary.temporary_count}</em>）· 利用率 <em className="num">{pct(greenfieldSummary.new_capacity_utilization, 0)}</em>
                </span>
              </div>
            )}
          </div>
        )}

        {(notice || localError) && (
          <div className={`dx-inline-notice ${lastTurn?.status === 'FAILED' || localError ? 'is-error' : ''}`}>
            <AlertCircle size={14} />
            <p>{localError ?? notice}</p>
          </div>
        )}
      </div>
    </aside>
  )
}
