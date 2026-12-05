import { create } from 'zustand'
import type { BasemapStyle, CStatus, FacilityMode, OptimizationCandidate, TaskMode, TurnEnvelope } from '../api/types'

export type { FacilityMode }

export type WorkspaceMessage = {
  id: string
  role: 'assistant' | 'user'
  text: string
  createdAt: string
  turn?: TurnEnvelope
}

export type AppPage = 'plan' | 'results'
export type PlanTab = 'assess' | 'damage' | 'recover' | 'greenfield'
export type PlanningStage = 'assess' | 'damage' | 'recover' | 'greenfield'
export type BudgetId = 'low' | 'mid' | 'high' | 'max'
export type WalkMin = 10 | 15 | 20 | 30

export function turnStage(turn?: TurnEnvelope | null): PlanningStage | null {
  if (!turn || turn.status !== 'SUCCEEDED') return null
  if (turn.task_type === 'greenfield_plan') return 'greenfield'
  if (
    turn.task_type === 'disaster_recovery'
    || Boolean(turn.composite?.comparison)
    || turn.task_type === 'optimize'
    || turn.task_type === 'optimize_budget'
    || (
      turn.task_type === 'diagnose_intervene'
      && typeof turn.metrics?.optimized_served_demand === 'number'
      && Number.isFinite(turn.metrics.optimized_served_demand)
    )
  ) {
    return 'recover'
  }
  if (turn.task_type === 'stress_test' || turn.intent === 'stress_test') return 'damage'
  if (turn.task_type === 'assess' || turn.intent === 'assess' || turn.task_type === 'diagnose_intervene') {
    return 'assess'
  }
  return null
}

export const WALK_MIN_OPTIONS: readonly WalkMin[] = [10, 15, 20, 30] as const
export const DEFAULT_WALK_MIN: WalkMin = 15
export const DEFAULT_DEMAND_RATIO = 0.2
export const DEFAULT_TARGET_COVERAGE = 0.90
export const DEFAULT_FACILITY_MODE: FacilityMode = 'hybrid'

export type CandidatePolicy = 'standalone' | 'stackable' | 'exclusive_group'

export type RecoveryCandidate = {
  optionId?: string
  shelterId: string
  capacity: number
  cost: number
  tier?: 1 | 2
  tierLabel?: string
  policy?: CandidatePolicy
  exclusiveGroup?: string
}

export type RecoveryPlan = {
  budget: number
  damagedIds: string[]
  candidates: RecoveryCandidate[]
  walkMin?: number
  demandRatio?: number
}

export type FlyToTarget = {
  lon: number
  lat: number
  zoom?: number
  shelterId?: string
  pitch?: number
  bearing?: number
  duration?: number
  overview?: boolean
  seq: number
}

export type MapCameraTarget = {
  center?: [number, number]
  zoom?: number
  pitch?: number
  bearing?: number
  duration?: number
  bounds?: [[number, number], [number, number]]
  overview?: boolean
  seq: number
}

export type StageSnapshot = {
  id: string
  label: string
  stage: PlanningStage | null
  messages: WorkspaceMessage[]
  activeTurnId: string | null
  activeStatus: CStatus | null
  activeResultId: string | null
  planTab: PlanTab
  resultsStage: 'auto' | PlanningStage
  stressedShelterIds: string[]
  recoveryPlan: RecoveryPlan | null
  walkMin: number
  demandRatio: number
  budgetId: BudgetId
  targetCoverage: number
  facilityMode: FacilityMode
}

export type WorkspaceState = {
  regionId: string
  sessionId: string | null
  sessionBusy: boolean
  sessionError: string | null
  messages: WorkspaceMessage[]
  activeTurnId: string | null
  activeStatus: CStatus | null
  activeResultId: string | null
  // Analysis parameters (shared with MapView & ResultsPage)
  walkMin: number
  demandRatio: number
  budgetId: BudgetId
  targetCoverage: number
  facilityMode: FacilityMode
  planTab: PlanTab
  resultsStage: 'auto' | PlanningStage
  historyStack: StageSnapshot[]
  // Round 3 3D camera & floating Agent Dock state
  is3D: boolean
  mapCamera: MapCameraTarget | null
  agentOpen: boolean
  candidatesExpanded: boolean
  // Map-First UI state
  activeMode: TaskMode
  drawerOpen: boolean
  copilotOpen: boolean
  evidenceOpen: boolean
  introOpen: boolean
  basemapStyle: BasemapStyle
  tiandituToken: string
  selectedShelterId: string | null
  flyToTarget: FlyToTarget | null
  stressedShelterIds: string[]
  optCandidates: OptimizationCandidate[]
  page: AppPage
  recoveryPlan: RecoveryPlan | null
  // Actions
  setRegion: (regionId: string) => void
  setSession: (sessionId: string) => void
  setSessionBusy: (busy: boolean, error?: string | null) => void
  setMessages: (messages: WorkspaceMessage[]) => void
  addMessage: (message: WorkspaceMessage) => void
  updateTurn: (turn: TurnEnvelope) => void
  setActive: (turnId: string | null, status: CStatus | null) => void
  clearSessionMessages: () => void
  setWalkMin: (walkMin: number) => void
  setDemandRatio: (demandRatio: number) => void
  setBudgetId: (budgetId: BudgetId) => void
  setTargetCoverage: (targetCoverage: number) => void
  setFacilityMode: (facilityMode: FacilityMode) => void
  setPlanTab: (planTab: PlanTab) => void
  setResultsStage: (stage: 'auto' | PlanningStage) => void
  pushStageSnapshot: (label: string, stage?: PlanningStage | null) => string
  discardStageSnapshot: (snapshotId: string) => void
  undoLastStage: () => { restoredLabel: string; survivingTurnIds: string[] } | null
  rollbackStage: (stage: PlanningStage) => { removedCount: number; survivingTurnIds: string[] }
  setIs3D: (is3D: boolean) => void
  toggleIs3D: () => void
  toggle3D: () => void
  setMapCamera: (target: Omit<MapCameraTarget, 'seq'>) => void
  setAgentOpen: (open: boolean) => void
  setCandidatesExpanded: (open: boolean) => void
  setActiveMode: (mode: TaskMode) => void
  setDrawerOpen: (open: boolean) => void
  setCopilotOpen: (open: boolean) => void
  setEvidenceOpen: (open: boolean) => void
  setIntroOpen: (open: boolean) => void
  setBasemapStyle: (style: BasemapStyle) => void
  setTiandituToken: (token: string) => void
  setSelectedShelterId: (shelterId: string | null) => void
  flyTo: (
    lon: number,
    lat: number,
    shelterId?: string,
    zoom?: number,
    opts?: { pitch?: number; bearing?: number; duration?: number; overview?: boolean },
  ) => void
  flyToOverview: (opts?: { pitch?: number; bearing?: number; duration?: number }) => void
  toggleStressedShelter: (shelterId: string) => void
  setStressedShelterIds: (ids: string[]) => void
  addOptCandidate: (shelterId: string, capacity?: string, cost?: string) => void
  setOptCandidates: (candidates: OptimizationCandidate[]) => void
  setPage: (page: AppPage) => void
  setRecoveryPlan: (plan: RecoveryPlan | null) => void
}

const initialRegion = typeof window !== 'undefined' ? sessionStorage.getItem('sp-region') ?? 'shiqi' : 'shiqi'
const initialIntro = typeof window !== 'undefined' ? sessionStorage.getItem('sp-intro-dismissed') !== '1' : true
const initialTianditu = typeof window !== 'undefined' ? localStorage.getItem('sp-tianditu-token') ?? '' : ''

const MAX_HISTORY_SNAPSHOTS = 15

function extractSurvivingTurnIds(messages: WorkspaceMessage[]): string[] {
  const ids: string[] = []
  const seen = new Set<string>()
  for (const m of messages) {
    const tid = m.turn?.turn_id
    if (tid && !seen.has(tid)) {
      seen.add(tid)
      ids.push(tid)
    }
  }
  return ids
}

function cloneRecoveryPlan(plan: RecoveryPlan | null): RecoveryPlan | null {
  if (!plan) return null
  return {
    ...plan,
    damagedIds: [...plan.damagedIds],
    candidates: plan.candidates.map((c) => ({ ...c })),
  }
}

export const useWorkspace = create<WorkspaceState>((set, get) => ({
  regionId: initialRegion,
  sessionId: null,
  sessionBusy: false,
  sessionError: null,
  messages: [],
  activeTurnId: null,
  activeStatus: null,
  activeResultId: null,
  walkMin: DEFAULT_WALK_MIN,
  demandRatio: DEFAULT_DEMAND_RATIO,
  budgetId: 'high',
  targetCoverage: DEFAULT_TARGET_COVERAGE,
  facilityMode: DEFAULT_FACILITY_MODE,
  planTab: 'assess',
  resultsStage: 'auto',
  historyStack: [],
  is3D: true,
  mapCamera: null,
  agentOpen: false,
  candidatesExpanded: false,
  activeMode: 'assess',
  drawerOpen: true,
  copilotOpen: true,
  evidenceOpen: false,
  introOpen: initialIntro,
  basemapStyle: 'amap_light',
  tiandituToken: initialTianditu,
  selectedShelterId: null,
  flyToTarget: null,
  stressedShelterIds: [],
  optCandidates: [],
  page: 'plan',
  recoveryPlan: null,

  setRegion: (regionId) => {
    if (typeof window !== 'undefined') sessionStorage.setItem('sp-region', regionId)
    set({
      regionId,
      sessionId: null,
      messages: [],
      activeTurnId: null,
      activeStatus: null,
      activeResultId: null,
      selectedShelterId: null,
      stressedShelterIds: [],
      optCandidates: [],
      recoveryPlan: null,
      candidatesExpanded: false,
      page: 'plan',
      planTab: 'assess',
      resultsStage: 'auto',
      historyStack: [],
    })
  },
  setSession: (sessionId) => set({ sessionId, sessionError: null }),
  setSessionBusy: (sessionBusy, sessionError = null) => set({ sessionBusy, sessionError }),
  setMessages: (messages) => {
    const isSpatialResult = (t?: TurnEnvelope) => Boolean(
      t && t.status === 'SUCCEEDED' && t.result_id && t.task_type !== 'explain_result' && t.intent !== 'explain_result',
    )
    const lastSucceeded = [...messages].reverse().find((m) => isSpatialResult(m.turn))
    const lastTurn = [...messages].reverse().find((m) => m.turn)
    set({
      messages,
      activeTurnId: lastTurn?.turn?.turn_id ?? null,
      activeStatus: lastTurn?.turn?.status ?? null,
      activeResultId: lastSucceeded?.turn?.result_id ?? null,
      resultsStage: 'auto',
      historyStack: [],
    })
  },
  addMessage: (message) => set((state) => ({ messages: [...state.messages, message] })),
  updateTurn: (turn) => set((state) => {
    const keepResult = turn.task_type === 'explain_result' || turn.intent === 'explain_result'
    const succeededSpatial = !keepResult && turn.status === 'SUCCEEDED'
    return {
      messages: state.messages.map((message) => message.id === turn.turn_id ? { ...message, turn } : message),
      activeStatus: turn.status,
      activeResultId: succeededSpatial
        ? turn.result_id ?? state.activeResultId
        : state.activeResultId,
      resultsStage: succeededSpatial ? 'auto' : state.resultsStage,
    }
  }),
  setActive: (activeTurnId, activeStatus) => set({ activeTurnId, activeStatus }),
  clearSessionMessages: () => set({
    messages: [],
    activeTurnId: null,
    activeStatus: null,
    activeResultId: null,
    recoveryPlan: null,
    resultsStage: 'auto',
    historyStack: [],
  }),
  setWalkMin: (walkMin) => set({ walkMin }),
  setDemandRatio: (demandRatio) => set({
    demandRatio: Math.round(Math.min(0.4, Math.max(0.1, demandRatio)) * 100) / 100,
  }),
  setBudgetId: (budgetId) => set({ budgetId }),
  setTargetCoverage: (targetCoverage) => set({
    targetCoverage: Math.round(Math.min(1, Math.max(0.5, targetCoverage)) * 100) / 100,
  }),
  setFacilityMode: (facilityMode) => set({ facilityMode }),
  setPlanTab: (planTab) => set({ planTab }),
  setResultsStage: (resultsStage) => set({ resultsStage }),
  pushStageSnapshot: (label, stage = null) => {
    const state = get()
    const id = `snap-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    const snapshot: StageSnapshot = {
      id,
      label,
      stage,
      messages: [...state.messages],
      activeTurnId: state.activeTurnId,
      activeStatus: state.activeStatus,
      activeResultId: state.activeResultId,
      planTab: state.planTab,
      resultsStage: state.resultsStage,
      stressedShelterIds: [...state.stressedShelterIds],
      recoveryPlan: cloneRecoveryPlan(state.recoveryPlan),
      walkMin: state.walkMin,
      demandRatio: state.demandRatio,
      budgetId: state.budgetId,
      targetCoverage: state.targetCoverage,
      facilityMode: state.facilityMode,
    }
    set({
      historyStack: [...state.historyStack, snapshot].slice(-MAX_HISTORY_SNAPSHOTS),
    })
    return id
  },
  discardStageSnapshot: (snapshotId) => set((state) => ({
    historyStack: state.historyStack.filter((s) => s.id !== snapshotId),
  })),
  undoLastStage: () => {
    const state = get()
    if (!state.historyStack.length) return null
    const top = state.historyStack[state.historyStack.length - 1]
    const rest = state.historyStack.slice(0, -1)
    const lastSpatialInTop = [...top.messages].reverse().find((m) => turnStage(m.turn) !== null)
    const restoredStage = top.stage ?? turnStage(lastSpatialInTop?.turn)
    set({
      messages: [...top.messages],
      activeTurnId: top.activeTurnId,
      activeStatus: top.activeStatus,
      activeResultId: top.activeResultId,
      planTab: restoredStage ?? top.planTab,
      resultsStage: top.resultsStage,
      stressedShelterIds: [...top.stressedShelterIds],
      recoveryPlan: cloneRecoveryPlan(top.recoveryPlan),
      walkMin: top.walkMin,
      demandRatio: top.demandRatio,
      budgetId: top.budgetId,
      targetCoverage: top.targetCoverage,
      facilityMode: top.facilityMode,
      selectedShelterId: null,
      historyStack: rest,
    })
    return {
      restoredLabel: top.label,
      survivingTurnIds: extractSurvivingTurnIds(top.messages),
    }
  },
  rollbackStage: (stage) => {
    const state = get()
    const removedTurnIds = new Set<string>()
    const removedMsgIds = new Set<string>()
    let lastNonExplainRemoved = false

    for (let i = 0; i < state.messages.length; i += 1) {
      const msg = state.messages[i]
      if (!msg.turn) continue
      const t = msg.turn
      const isExplain = t.task_type === 'explain_result' || t.intent === 'explain_result'
      let shouldRemove = false

      if (isExplain) {
        shouldRemove = lastNonExplainRemoved
      } else {
        const st = turnStage(t)
        if (st === stage) {
          shouldRemove = true
        } else if (
          stage === 'damage'
          && st === 'recover'
          && (
            t.task_type === 'disaster_recovery'
            || Boolean(t.composite?.comparison)
            || /停用场所/.test(t.user_text ?? '')
          )
        ) {
          shouldRemove = true
        }
        lastNonExplainRemoved = shouldRemove
      }

      if (shouldRemove) {
        removedTurnIds.add(t.turn_id)
        removedMsgIds.add(msg.id)
        removedMsgIds.add(`${t.turn_id}-user`)
        const prev = state.messages[i - 1]
        if (prev && prev.role === 'user' && !prev.turn) {
          removedMsgIds.add(prev.id)
        }
      }
    }

    const survivingMessages = state.messages.filter((m) => !removedMsgIds.has(m.id))
    const survivingTurnIds = extractSurvivingTurnIds(survivingMessages)
    const lastSpatialMsg = [...survivingMessages].reverse().find((m) => turnStage(m.turn) !== null)
    const lastTurnMsg = [...survivingMessages].reverse().find((m) => Boolean(m.turn))
    const lastSpatialStage = turnStage(lastSpatialMsg?.turn)

    const nextPlanTab: PlanTab = state.planTab === stage && lastSpatialStage
      ? lastSpatialStage
      : state.planTab

    // Prune undo snapshots that still contain removed turns or duplicate the new surviving state.
    const survivingKey = survivingTurnIds.join(',')
    const prunedStack = state.historyStack.filter((snap) => {
      const snapIds = extractSurvivingTurnIds(snap.messages)
      if (snapIds.some((id) => removedTurnIds.has(id))) return false
      return snapIds.join(',') !== survivingKey
    })

    set({
      messages: survivingMessages,
      activeTurnId: lastTurnMsg?.turn?.turn_id ?? null,
      activeStatus: lastTurnMsg?.turn?.status ?? null,
      activeResultId: lastSpatialMsg?.turn?.result_id ?? null,
      resultsStage: 'auto',
      selectedShelterId: null,
      planTab: nextPlanTab,
      stressedShelterIds: stage === 'damage' ? [] : state.stressedShelterIds,
      recoveryPlan: stage === 'damage' || stage === 'recover' ? null : state.recoveryPlan,
      historyStack: prunedStack,
    })

    return {
      removedCount: removedTurnIds.size,
      survivingTurnIds,
    }
  },
  setIs3D: (is3D) => set({ is3D }),
  toggleIs3D: () => set((state) => ({ is3D: !state.is3D })),
  toggle3D: () => set((state) => ({ is3D: !state.is3D })),
  setMapCamera: (target) => set((state) => ({
    mapCamera: { ...target, seq: (state.mapCamera?.seq ?? 0) + 1 },
  })),
  setAgentOpen: (agentOpen) => set({ agentOpen }),
  setCandidatesExpanded: (candidatesExpanded) => set({ candidatesExpanded }),
  setActiveMode: (activeMode) => set({ activeMode, drawerOpen: true }),
  setDrawerOpen: (drawerOpen) => set({ drawerOpen }),
  setCopilotOpen: (copilotOpen) => set({ copilotOpen }),
  setEvidenceOpen: (evidenceOpen) => set({ evidenceOpen }),
  setIntroOpen: (introOpen) => {
    if (typeof window !== 'undefined' && !introOpen) sessionStorage.setItem('sp-intro-dismissed', '1')
    set({ introOpen })
  },
  setBasemapStyle: (basemapStyle) => set({ basemapStyle }),
  setTiandituToken: (tiandituToken) => {
    if (typeof window !== 'undefined') localStorage.setItem('sp-tianditu-token', tiandituToken)
    set({ tiandituToken })
  },
  setSelectedShelterId: (selectedShelterId) => set({ selectedShelterId }),
  flyTo: (lon, lat, shelterId, zoom = 14.3, opts) => set((state) => ({
    page: 'plan',
    selectedShelterId: shelterId !== undefined ? shelterId : state.selectedShelterId,
    flyToTarget: {
      lon,
      lat,
      zoom,
      shelterId,
      pitch: opts?.pitch,
      bearing: opts?.bearing,
      duration: opts?.duration,
      overview: opts?.overview,
      seq: (state.flyToTarget?.seq ?? 0) + 1,
    },
    mapCamera: {
      center: [lon, lat],
      zoom,
      pitch: opts?.pitch,
      bearing: opts?.bearing,
      duration: opts?.duration ?? 850,
      overview: opts?.overview,
      seq: (state.mapCamera?.seq ?? 0) + 1,
    },
  })),
  flyToOverview: (opts) => set((state) => ({
    flyToTarget: {
      lon: 0,
      lat: 0,
      overview: true,
      pitch: opts?.pitch,
      bearing: opts?.bearing,
      duration: opts?.duration ?? 900,
      seq: (state.flyToTarget?.seq ?? 0) + 1,
    },
    mapCamera: {
      overview: true,
      pitch: opts?.pitch,
      bearing: opts?.bearing,
      duration: opts?.duration ?? 900,
      seq: (state.mapCamera?.seq ?? 0) + 1,
    },
  })),
  toggleStressedShelter: (shelterId) => set((state) => ({
    stressedShelterIds: state.stressedShelterIds.includes(shelterId)
      ? state.stressedShelterIds.filter((id) => id !== shelterId)
      : [...state.stressedShelterIds, shelterId],
  })),
  setStressedShelterIds: (stressedShelterIds) => set({ stressedShelterIds }),
  addOptCandidate: (shelterId, capacity = '400', cost = '1') => set((state) => {
    if (state.optCandidates.length >= 12) return state
    if (state.optCandidates.some((c) => c.shelterId === shelterId)) return state
    return {
      optCandidates: [
        ...state.optCandidates,
        { id: `cand-${crypto.randomUUID()}`, shelterId, capacity, cost },
      ],
    }
  }),
  setOptCandidates: (optCandidates) => set({ optCandidates }),
  setPage: (page) => set({ page }),
  setRecoveryPlan: (recoveryPlan) => set({ recoveryPlan }),
}))
